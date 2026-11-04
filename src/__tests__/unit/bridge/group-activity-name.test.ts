import '../../setup/test-setup.js';
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { CODELARK_HOME } from '../../../configuration/paths.js';
import * as router from '../../../bridge/session/channel-router.js';
import {
  groupNameWithActivity,
  syncGroupActivityName,
} from '../../../bridge/turn/group-activity-name.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter } from '../../helpers/bridge/test-bridge-utils.js';

beforeEach(() => resetBridgeTestState());

const address = { channelType: 'feishu', chatId: 'oc_task', chatKind: 'group' as const, userId: 'ou_owner' };

it('places the activity mark after the bot prefix and keeps it inside 60 code points', () => {
  assert.equal(groupNameWithActivity('[codelark]任务', 'running', 'codelark'), '[codelark][running]任务');
  assert.equal(groupNameWithActivity('[running][codelark]任务', 'done', 'codelark'), '[codelark][done]任务');
  assert.equal(groupNameWithActivity('[codelark][running]任务', 'done', 'codelark'), '[codelark][done]任务');
  assert.equal(groupNameWithActivity('  [done][codelark]任务  ', 'clear', 'codelark'), '[codelark]任务');
  assert.equal(groupNameWithActivity('clk-activity', 'running', 'codelark'), '[codelark][running]clk-activity');
  assert.equal(groupNameWithActivity('clk-activity', 'clear', 'codelark'), 'clk-activity');
  const next = groupNameWithActivity('名'.repeat(60), 'running', 'codelark');
  assert.equal([...next].length, 60);
  assert.equal(next.startsWith('[codelark][running]'), true);
});

it('renames a group from running to done once, and skips private or cloud-document chats', async () => {
  const store = initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  adapter.groupNames.set(address.chatId, '[codelark]任务');

  await syncGroupActivityName(adapter, binding, 'running');
  await syncGroupActivityName(adapter, binding, 'running');
  assert.deepEqual(adapter.renamedGroups.map((item) => item.name), ['[codelark][running]任务']);
  assert.deepEqual(adapter.renameOptions, [{ exact: true }]);

  await syncGroupActivityName(adapter, binding, 'done');
  assert.equal(adapter.groupNames.get(address.chatId), '[codelark][done]任务');

  store.updateChannelChat(binding.id, { chatKind: 'p2p' });
  await syncGroupActivityName(adapter, binding, 'clear');
  store.updateChannelChat(binding.id, {
    chatKind: 'group',
    cloudDocumentChat: { provider: 'feishu', fileToken: 'doc', fileType: 'docx' },
  });
  await syncGroupActivityName(adapter, binding, 'clear');
  assert.equal(adapter.groupNames.get(address.chatId), '[codelark][done]任务');

  store.updateChannelChat(binding.id, { cloudDocumentChat: undefined });
  const bare = new RecordingAdapter();
  (bare as { getGroupChatInfo?: unknown }).getGroupChatInfo = undefined;
  bare.groupNames.set(address.chatId, '[codelark]任务');
  await syncGroupActivityName(bare, binding, 'running');
  assert.equal(bare.renamedGroups.length, 0);
});

it('keeps a failed rename retryable and applies queued statuses in order', async () => {
  initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  adapter.groupNames.set(address.chatId, '[codelark]任务');
  let failures = 0;
  adapter.renameGroupChat = async () => {
    failures += 1;
    throw new Error('rename down');
  };
  await syncGroupActivityName(adapter, binding, 'running');
  await syncGroupActivityName(adapter, binding, 'running');
  assert.equal(failures, 2);

  let reads = 0;
  let releaseFirst: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const ordered = new RecordingAdapter();
  ordered.groupNames.set(address.chatId, '[codelark]任务');
  ordered.getGroupChatInfo = async (chatId) => {
    reads += 1;
    if (reads === 1) await gate;
    const name = ordered.groupNames.get(chatId);
    return name ? { chatId, chatKind: 'group', name } : null;
  };
  const running = syncGroupActivityName(ordered, binding, 'running');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 1);
  const done = syncGroupActivityName(ordered, binding, 'done');
  releaseFirst();
  await running;
  await done;
  assert.deepEqual(ordered.renamedGroups.map((item) => item.name), [
    '[codelark][running]任务',
    '[codelark][done]任务',
  ]);
});
