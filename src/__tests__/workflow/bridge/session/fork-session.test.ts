import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { beforeEach, it } from 'node:test';
import { CODELARK_HOME } from '../../../../configuration/paths.js';
import { createConfigService } from '../../../../configuration/service.js';
import { handleForkSessionCommand } from '../../../../bridge/session/command-use-cases/fork-session.js';
import { readCardForkCheckpoint, saveCardForkCheckpoint } from '../../../../storage/card-fork-checkpoints.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter, inboundMessage } from '../../../helpers/bridge/test-bridge-utils.js';
import * as router from '../../../../bridge/session/channel-router.js';
import { scopedConfigForRuntime } from '../../../../bridge/session/support.js';

beforeEach(() => resetBridgeTestState());

function setup() {
  const store = initBridgeTestContext();
  const address = { channelType: 'feishu', chatId: 'source-chat', userId: 'ou_test', chatKind: 'group' as const };
  const binding = router.createBinding(address, CODELARK_HOME, 'source');
  store.updateSessionCodexThreadId(binding.bridgeSessionId, 'source-thread');
  store.updateSession(binding.bridgeSessionId, { runtime_status: 'running' });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: binding.bridgeSessionId }, {
    session: { requireMention: false }, runtime: { agent: 'codex', codex: { model: 'source-model', provider: 'tmux' } },
  });
  const checkpoint = { channelType: 'feishu', chatId: address.chatId, messageId: `card-${binding.id}`,
    sessionId: binding.bridgeSessionId, threadId: 'source-thread', signature: 'a'.repeat(40) };
  saveCardForkCheckpoint(checkpoint);
  const adapter = new RecordingAdapter();
  const msg = { ...inboundMessage(address, '/fork branch'), replyToMessageId: checkpoint.messageId };
  return { store, adapter, msg, args: 'branch', commandBinding: binding, checkpoint };
}

it('fork creates an independent group and session, inherits configuration, and leaves a running source untouched', async () => {
  const options = setup();
  const before = options.store.getSession(options.commandBinding.bridgeSessionId)!;
  let called = 0;
  const result = await handleForkSessionCommand({ ...options, forkThread: async (input) => {
    called++;
    assert.deepEqual(input, { threadId: 'source-thread', signature: options.checkpoint.signature, workingDirectory: CODELARK_HOME });
    return { threadId: 'child-thread' };
  } });
  assert.match(result.response, /已创建分支/);
  assert.equal(called, 1);
  assert.equal(options.adapter.createdGroups.length, 1);
  const group = options.adapter.createdGroups[0]!;
  const binding = options.store.getChannelChat('feishu', group.chatId)!;
  assert.notEqual(binding.bridgeSessionId, before.id);
  const child = options.store.getSession(binding.bridgeSessionId)!;
  assert.equal(child.runtime?.codex?.threadId, 'child-thread');
  assert.equal(child.runtime?.general?.tmuxSessionName, undefined);
  assert.ok(child.mirror_last_event_at);
  assert.deepEqual(options.store.getSession(before.id), before);
  assert.equal(options.store.getChannelChat('feishu', options.msg.address.chatId)?.bridgeSessionId, before.id);
  assert.deepEqual(scopedConfigForRuntime(binding, child).config.runtime,
    scopedConfigForRuntime(options.commandBinding, before).config.runtime);
  assert.equal(scopedConfigForRuntime(binding, child).config.session.requireMention, false);
  assert.deepEqual(readCardForkCheckpoint('feishu', options.msg.address.chatId, options.checkpoint.messageId), options.checkpoint);
  assert.equal(readCardForkCheckpoint('other-bot', options.msg.address.chatId, options.checkpoint.messageId), null);
  assert.equal(readCardForkCheckpoint('feishu', 'other-chat', options.checkpoint.messageId), null);
});

it('rejects missing replies and unknown card boundaries before creating anything', async () => {
  const options = setup();
  const forkThread = async () => { assert.fail('must not fork'); };
  const missing = await handleForkSessionCommand({ ...options, forkThread, msg: { ...options.msg, replyToMessageId: undefined } });
  assert.match(missing.response, /请回复/);
  const unknown = await handleForkSessionCommand({ ...options, forkThread, msg: { ...options.msg, replyToMessageId: 'unknown' } });
  assert.match(unknown.response, /没有可用的历史边界/);
  assert.equal(options.adapter.createdGroups.length, 0);
});

it('reports native fork and group failures without claiming completion or changing the source binding', async () => {
  const options = setup();
  const failed = await handleForkSessionCommand({ ...options, forkThread: async () => { throw new Error('missing history'); } });
  assert.match(failed.response, /分叉历史失败.*missing history/);
  assert.equal(options.adapter.createdGroups.length, 0);
  options.adapter.createGroupChat = async () => { throw new Error('permission denied'); };
  const groupFailed = await handleForkSessionCommand({ ...options, forkThread: async () => ({ threadId: 'recoverable-thread' }) });
  assert.match(groupFailed.response, /recoverable-thread.*建群失败.*permission denied/);
  assert.equal(options.store.getChannelChat('feishu', options.msg.address.chatId)?.bridgeSessionId, options.commandBinding.bridgeSessionId);
});
