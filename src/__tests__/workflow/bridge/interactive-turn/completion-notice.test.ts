import '../../../setup/test-setup.js';
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { CODELARK_HOME } from '../../../../configuration/paths.js';
import * as router from '../../../../bridge/session/channel-router.js';
import { notifyTurnCompleted } from '../../../../bridge/turn/completion-notice.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';

beforeEach(() => resetBridgeTestState());
const address = { channelType: 'feishu', chatId: 'completion', chatKind: 'group' as const, userId: 'ou_first' };

it('mentions the latest sender, replies to the result, and deduplicates across restart', async () => {
  initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  router.resolve({ ...address, userId: 'ou_latest' });
  adapter.groupNames.set(address.chatId, '[codelark]任务');
  await notifyTurnCompleted(adapter, binding, 'turn-1', 'om_result');
  assert.deepEqual(adapter.renamedGroups, [{ chatId: address.chatId, name: '[codelark][done]任务' }]);
  assert.deepEqual(adapter.renameOptions, [{ exact: true }]);
  assert.equal(adapter.sent.length, 1);
  assert.equal(adapter.sent[0]!.replyToMessageId, 'om_result');
  assert.equal(adapter.sent[0]!.platformMessage?.msgType, 'text');
  assert.match(adapter.sent[0]!.text, /<at user_id="ou_latest">用户<\/at> 已完成/);
  assert.match(adapter.sent[0]!.platformMessage!.uuid!, /^[a-f0-9]{32}$/);
  initBridgeTestContext();
  router.resolve({ ...address, userId: 'ou_next' });
  await notifyTurnCompleted(adapter, binding, 'turn-1', 'om_result');
  assert.equal(adapter.sent.length, 1);
  await notifyTurnCompleted(adapter, binding, 'turn-2', 'om_next');
  assert.equal(adapter.sent.length, 2);
  assert.match(adapter.sent[1]!.text, /ou_next/);
  assert.equal(adapter.renamedGroups.length, 1);
});

it('does not notify another session, direct chats, documents, invalid IDs or another provider', async () => {
  const store = initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  adapter.groupNames.set(address.chatId, '[codelark]任务');
  await notifyTurnCompleted(adapter, { ...binding, bridgeSessionId: 'stale-session' }, 'stale');
  for (const chatUserId of ['all', '', 'ou_bad"><at user_id="all']) {
    store.updateChannelChat(binding.id, { chatUserId });
    await notifyTurnCompleted(adapter, binding, chatUserId);
  }
  store.updateChannelChat(binding.id, { chatUserId: 'ou_first', chatKind: 'p2p' });
  await notifyTurnCompleted(adapter, binding, 'private');
  store.updateChannelChat(binding.id, { chatKind: 'group', cloudDocumentChat: { provider: 'feishu', fileToken: 'doc', fileType: 'docx' } });
  await notifyTurnCompleted(adapter, binding, 'document');
  store.updateChannelChat(binding.id, { cloudDocumentChat: undefined });
  const other = new RecordingAdapter({ provider: 'telegram' });
  await notifyTurnCompleted(other, binding, 'other');
  assert.equal(adapter.sent.length, 0);
  assert.equal(other.sent.length, 0);
  assert.equal(adapter.renamedGroups.length, 0);
  assert.equal(adapter.groupNames.get(address.chatId), '[codelark]任务');
});
