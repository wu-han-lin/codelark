import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, it } from 'node:test';
import type { CreateGroupChatOptions, CreatedGroupChat } from '../../../../channels/contracts.js';
import { createConfigService } from '../../../../configuration/service.js';
import {
  _testOnlyResetForkPickerGuards,
  handleForkSessionCommand,
  parseForkCommandArgs,
} from '../../../../bridge/session/command-use-cases/fork-session.js';
import { handleBridgeCommand } from '../../../../bridge/command/dispatch.js';
import { isBridgeCommandText } from '../../../../bridge/command/aliases.js';
import { readPendingCrossRuntimeHandoff } from '../../../../bridge/session/cross-runtime-handoff.js';
import { parseCommandCallbackData } from '../../../../bridge/command/callbacks.js';
import { _testOnlyWaitForDeliveryQueuesForTests } from '../../../../channels/delivery/deliver.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter, inboundMessage } from '../../../helpers/bridge/test-bridge-utils.js';

beforeEach(() => {
  resetBridgeTestState();
  _testOnlyResetForkPickerGuards();
});

class CrossForkAdapter extends RecordingAdapter {
  historyIds: string[] = [];
  forwarded: string[] = [];
  members: string[] | Error = [];
  groupOptions: CreateGroupChatOptions[] = [];
  async listChatMessageIdsThrough(_chatId: string, messageId: string, precedingLimit: number): Promise<string[]> {
    assert.ok(this.historyIds.includes(messageId), `unknown boundary ${messageId}`);
    return this.historyIds.slice(0, this.historyIds.indexOf(messageId) + 1).slice(-(precedingLimit + 1));
  }
  async forwardChatMessage(messageId: string, _chatId: string): Promise<string> {
    this.forwarded.push(messageId);
    return `forwarded-${messageId}`;
  }
  async listChatMemberUserIds(_chatId: string): Promise<string[]> {
    if (this.members instanceof Error) throw this.members;
    return this.members;
  }
  override async createGroupChat(options: CreateGroupChatOptions): Promise<CreatedGroupChat> {
    this.groupOptions.push(options);
    return super.createGroupChat(options);
  }
}

function setupClaudeSource() {
  const store = initBridgeTestContext();
  const session = store.createSession('排查 (Claude Code)', '', '', os.tmpdir(), undefined, { activeRuntime: 'claude' });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { agent: 'claude', claude: { provider: 'sdk' } } });
  store.addMessage(session.id, 'user', '我们在排查秘密代号 FORK-4242 的配置项');
  store.addMessage(session.id, 'assistant', '确认 FORK-4242 位于 config.toml 第 7 行。');
  const address = { channelType: 'feishu' as const, chatId: 'chat-fork-src', userId: 'ou_owner', chatKind: 'group' as const };
  const binding = store.upsertChannelChat({ ...address, bridgeSessionId: session.id, runtimeBridgeSessionIds: { claude: session.id } });
  const adapter = new CrossForkAdapter();
  adapter.historyIds = ['h1', 'h2', 'h3', 'cmd-fork'];
  adapter.members = ['ou_owner', 'ou_teammate'];
  return { store, session, address, binding, adapter };
}

it('parses /fork runtime targets, names, anchors and initial prompts', () => {
  assert.deepEqual(parseForkCommandArgs(''), { kind: 'picker' });
  assert.deepEqual(parseForkCommandArgs('分支 A'), { kind: 'execute', name: '分支 A' });
  assert.deepEqual(parseForkCommandArgs('claude 排查分支'), { kind: 'execute', target: { runtime: 'claude' }, name: '排查分支' });
  assert.deepEqual(parseForkCommandArgs('-r agy --at om_card -- 继续\n第二行'), {
    kind: 'execute', target: { runtime: 'agy' }, atMessageId: 'om_card', initialPrompt: '继续\n第二行',
  });
  assert.deepEqual(parseForkCommandArgs('"codex 修复" --runtime=cursor --limit 10 --before om_cmd'), {
    kind: 'execute', target: { runtime: 'cursor' }, name: 'codex 修复', beforeMessageId: 'om_cmd', maxInlineMessages: 10,
  });
  assert.deepEqual(parseForkCommandArgs('新群 codex'), { kind: 'execute', name: '新群 codex' });
  assert.equal(parseForkCommandArgs('-r nope').kind, 'invalid');
  assert.equal(parseForkCommandArgs('claude -r agy').kind, 'invalid');
  assert.equal(parseForkCommandArgs('-r claude --limit 999').kind, 'invalid');
  assert.equal(isBridgeCommandText('/fork claude\n多行首条指令'), true);
});

it('bare /fork shows a runtime picker whose buttons carry the fork anchor', async () => {
  const { store, address, binding, adapter } = setupClaudeSource();
  const result = await handleForkSessionCommand({ adapter, msg: inboundMessage(address, '/fork', 'cmd-fork'), args: '', commandBinding: binding, store });
  assert.equal(adapter.groupOptions.length, 0);
  const buttons = result.richCard!.sections!.flatMap((section) => section.actions || []).flat();
  const commands = buttons.map((button) => parseCommandCallbackData(button.callbackData!)!.commandText);
  assert.equal(buttons[0]!.text, 'Claude Code · 同 Runtime');
  assert.equal(commands[0], '/fork -r claude --before cmd-fork');
  assert.ok(commands.includes('/fork -r codex --before cmd-fork'));
  assert.ok(commands.includes('/fork -r agy --before cmd-fork'));
  const replied = await handleForkSessionCommand({ adapter, msg: { ...inboundMessage(address, '/fork', 'cmd-2'), replyToMessageId: 'h2' }, args: '', commandBinding: binding, store });
  const replyCommands = replied.richCard!.sections!.flatMap((section) => section.actions || []).flat()
    .map((button) => parseCommandCallbackData(button.callbackData!)!.commandText);
  assert.ok(replyCommands.includes('/fork -r agy --at h2'));
});

it('/fork -r agy creates a new group carrying Claude history, invites original members and forwards prior messages', async () => {
  const { store, session, address, binding, adapter } = setupClaudeSource();
  const msg = inboundMessage(address, '/fork -r agy -- 代号是什么？', 'cmd-fork');
  const result = await handleForkSessionCommand({ adapter, msg, args: '-r agy -- 代号是什么？', commandBinding: binding, store });
  assert.match(result.response, /已创建分支群「排查 → Antigravity」/);
  assert.match(result.response, /Claude Code → Antigravity/);
  assert.deepEqual(adapter.groupOptions[0]!.userIds, ['ou_owner', 'ou_teammate']);
  // The /fork command itself is excluded from the forwarded history.
  assert.deepEqual(adapter.forwarded, ['h1', 'h2', 'h3']);
  const group = adapter.createdGroups[0]!;
  const newBinding = store.getChannelChat('feishu', group.chatId)!;
  const child = store.getSession(newBinding.bridgeSessionId)!;
  assert.equal(child.runtime?.activeRuntime, 'agy');
  assert.notEqual(child.id, session.id);
  const pending = readPendingCrossRuntimeHandoff(child.id)!;
  assert.match(pending.inlineContext, /FORK-4242/);
  assert.equal(pending.sourceSessionId, session.id);
  assert.equal(result.postDeliveryUserMessages?.[0]?.address.chatId, group.chatId);
  assert.equal(result.postDeliveryUserMessages?.[0]?.text, '代号是什么？');
  // Source chat stays bound to the original Claude session.
  assert.equal(store.getChannelChat('feishu', address.chatId)!.bridgeSessionId, session.id);
});

it('/fork [name] on a non-Codex session forks within the same runtime by carrying history', async () => {
  const { store, address, binding, adapter } = setupClaudeSource();
  const result = await handleForkSessionCommand({ adapter, msg: inboundMessage(address, '/fork 同栈分支', 'cmd-fork'), args: '同栈分支', commandBinding: binding, store });
  assert.match(result.response, /同 Runtime，携带历史上下文/);
  const child = store.getSession(store.getChannelChat('feishu', adapter.createdGroups[0]!.chatId)!.bridgeSessionId)!;
  assert.equal(child.runtime?.activeRuntime, 'claude');
  assert.ok(readPendingCrossRuntimeHandoff(child.id));
  assert.equal(adapter.createdGroups[0]!.name, '同栈分支');
});

it('member lookup failures still create the branch but say only the operator was invited', async () => {
  const { store, address, binding, adapter } = setupClaudeSource();
  adapter.members = new Error('no chat member scope');
  const result = await handleForkSessionCommand({ adapter, msg: inboundMessage(address, '/fork -r kimi', 'cmd-fork'), args: '-r kimi', commandBinding: binding, store });
  assert.match(result.response, /读取原群成员失败（no chat member scope），新群仅邀请了你/);
  assert.deepEqual(adapter.groupOptions[0]!.userIds, ['ou_owner']);
});

it('picker callbacks do not create duplicate groups for the same target', async () => {
  const { store, address, binding, adapter } = setupClaudeSource();
  const click = { ...inboundMessage(address, '/fork -r agy --before cmd-fork', 'evt-1'), callbackData: 'clk-command::x', callbackMessageId: 'om_picker' };
  const first = await handleForkSessionCommand({ adapter, msg: click, args: '-r agy --before cmd-fork', commandBinding: binding, store });
  assert.match(first.response, /已创建分支群/);
  const second = await handleForkSessionCommand({ adapter, msg: { ...click, messageId: 'evt-2' }, args: '-r agy --before cmd-fork', commandBinding: binding, store });
  assert.match(second.response, /已用 Antigravity 创建过分支群/);
  assert.equal(adapter.createdGroups.length, 1);
  const other = await handleForkSessionCommand({ adapter, msg: { ...click, messageId: 'evt-3' }, args: '-r cursor --before cmd-fork', commandBinding: binding, store });
  assert.match(other.response, /已创建分支群/);
  assert.equal(adapter.createdGroups.length, 2);
});

it('/fork -r claude from a Codex session uses the transcript path and never calls the native fork', async () => {
  const codexHome = process.env.CODEX_HOME!;
  const threadId = '019e824e-10ef-7430-985d-4349ce6aabcd';
  const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '25');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const rolloutPath = path.join(sessionsDir, `rollout-2026-12-25T11-00-00-${threadId}.jsonl`);
  fs.writeFileSync(rolloutPath, [
    JSON.stringify({ timestamp: '2026-12-25T03:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: os.tmpdir() } }),
    JSON.stringify({ timestamp: '2026-12-25T03:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'Codex 里的目标：CODEX-FORK-77' } }),
    JSON.stringify({ timestamp: '2026-12-25T03:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', message: '已完成第一步。' } }),
  ].join('\n') + '\n');
  try {
    const store = initBridgeTestContext();
    const session = store.createSession('Codex Work', 'gpt-test', '', os.tmpdir());
    store.updateSessionCodexThreadId(session.id, threadId);
    const address = { channelType: 'feishu' as const, chatId: 'chat-codex-src', userId: 'ou_owner', chatKind: 'group' as const };
    const binding = store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
    const adapter = new CrossForkAdapter();
    adapter.historyIds = ['h1', 'cmd-fork'];
    const result = await handleForkSessionCommand({
      adapter, msg: inboundMessage(address, '/fork claude', 'cmd-fork'), args: 'claude', commandBinding: binding, store,
      forkThread: async () => assert.fail('native Codex fork must not run for cross-runtime targets'),
    });
    assert.match(result.response, /Codex → Claude Code/);
    const child = store.getSession(store.getChannelChat('feishu', adapter.createdGroups[0]!.chatId)!.bridgeSessionId)!;
    assert.equal(child.runtime?.activeRuntime, 'claude');
    assert.match(readPendingCrossRuntimeHandoff(child.id)!.inlineContext, /CODEX-FORK-77/);
    assert.deepEqual(adapter.forwarded, ['h1']);
  } finally {
    fs.rmSync(rolloutPath, { force: true });
  }
});

it('/runtime switch to a blank session offers a carry-context button that reuses the blank session', async () => {
  const { store, session, address, adapter } = setupClaudeSource();
  const deps = {
    getActiveTask: () => undefined,
    diagnoseSessionHealth: async () => null,
    diagnoseAllActiveSessions: async () => [],
  };
  const send = async (text: string, messageId: string) => {
    const before = adapter.sent.length;
    await handleBridgeCommand(adapter, inboundMessage(address, text, messageId), text, deps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    return adapter.sent.slice(before);
  };
  const switched = await send('/runtime agy', 'om_rt');
  const switchedBinding = store.getChannelChat('feishu', address.chatId)!;
  const blankAgy = switchedBinding.bridgeSessionId;
  assert.notEqual(blankAgy, session.id);
  const card = switched.find((m) => m.richCard)?.richCard;
  assert.ok(card, 'runtime switch should render a card with the carry button');
  const carry = card!.actions!.flat().find((button) => button.text === '携带原会话上下文')!;
  const carryCommand = parseCommandCallbackData(carry.callbackData!)!.commandText;
  assert.equal(carryCommand, `/handoff agy --from ${session.id}`);

  await send(carryCommand, 'om_carry');
  const after = store.getChannelChat('feishu', address.chatId)!;
  assert.equal(after.bridgeSessionId, blankAgy, 'blank target session is reused instead of orphaned');
  assert.equal(after.runtimeBridgeSessionIds?.claude, session.id);
  const pending = readPendingCrossRuntimeHandoff(blankAgy)!;
  assert.match(pending.inlineContext, /FORK-4242/);

  const rejected = await send('/handoff agy --from not-a-mapped-session', 'om_bad');
  assert.ok(rejected.some((m) => /不属于本群记住的 Runtime 会话/.test(m.text)));
});
