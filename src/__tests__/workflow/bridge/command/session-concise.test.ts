import '../../../setup/test-setup.js';
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { CODELARK_HOME } from '../../../../configuration/paths.js';
import { createConfigService } from '../../../../configuration/service.js';
import { handleBridgeCommand } from '../../../../bridge/command/dispatch.js';
import { isKnownBridgeCommand } from '../../../../bridge/command/aliases.js';
import { sessionUsesConcise } from '../../../../bridge/session/concise.js';
import * as router from '../../../../bridge/session/channel-router.js';
import { _testOnlyWaitForDeliveryQueuesForTests } from '../../../../channels/delivery/deliver.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter, inboundMessage } from '../../../helpers/bridge/test-bridge-utils.js';

beforeEach(() => resetBridgeTestState());
const address = (chatId: string) => ({ channelType: 'feishu', chatId, chatKind: 'group' as const, userId: 'user-1' });
let sequence = 0;
async function command(adapter: RecordingAdapter, chatId: string, text: string) {
  await handleBridgeCommand(adapter, inboundMessage(address(chatId), text, `concise-${++sequence}`), text,
    { getActiveTask: () => undefined, diagnoseSessionHealth: async () => null, diagnoseAllActiveSessions: async () => [] });
  await _testOnlyWaitForDeliveryQueuesForTests(adapter);
  return adapter.sent.at(-1)!.text;
}

it('defaults off, accepts on/off/status, persists per session, and rejects malformed arguments', async () => {
  initBridgeTestContext();
  const a = router.createBinding(address('a'), CODELARK_HOME);
  const b = router.createBinding(address('b'), CODELARK_HOME);
  const adapter = new RecordingAdapter();
  assert.equal(isKnownBridgeCommand('/concise'), true);
  assert.equal(sessionUsesConcise(a.bridgeSessionId), false);
  assert.match(await command(adapter, 'a', '/concise off'), /off/);
  assert.equal(sessionUsesConcise(a.bridgeSessionId), false);
  assert.equal(sessionUsesConcise(b.bridgeSessionId), false);
  assert.match(await command(adapter, 'a', '/concise status'), /off/);
  assert.match(await command(adapter, 'a', '/concise invalid'), /未更新/);
  assert.equal(sessionUsesConcise(a.bridgeSessionId), false);
  initBridgeTestContext();
  assert.equal(sessionUsesConcise(a.bridgeSessionId), false);
  assert.equal(createConfigService({ migrate: false }).resolve('session.concise', { kind: 'session', sessionId: a.bridgeSessionId }).source, 'session');
  assert.match(await command(adapter, 'a', '/concise'), /on/);
  assert.equal(sessionUsesConcise(a.bridgeSessionId), true);
});

for (const action of ['new', 'clear']) it(`${action} inherits explicit concise off`, async () => {
  initBridgeTestContext();
  router.createBinding(address('source'), CODELARK_HOME);
  const adapter = new RecordingAdapter();
  await command(adapter, 'source', '/concise off');
  await command(adapter, 'source', `/${action} concise-child`);
  const chatId = action === 'clear' ? 'source' : adapter.createdGroups[0]!.chatId;
  const store = initBridgeTestContext();
  assert.equal(sessionUsesConcise(store.getChannelChat('feishu', chatId)!.bridgeSessionId), false);
});

for (const action of ['new', 'clear']) it(`${action} inherits explicit concise on`, async () => {
  initBridgeTestContext();
  router.createBinding(address('source'), CODELARK_HOME);
  const adapter = new RecordingAdapter();
  await command(adapter, 'source', '/concise on');
  await command(adapter, 'source', `/${action} concise-child`);
  const chatId = action === 'clear' ? 'source' : adapter.createdGroups[0]!.chatId;
  const store = initBridgeTestContext();
  assert.equal(sessionUsesConcise(store.getChannelChat('feishu', chatId)!.bridgeSessionId), true);
});
