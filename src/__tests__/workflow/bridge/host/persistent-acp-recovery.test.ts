import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { initBridgeTestContext, RecordingAdapter, resetBridgeTestState } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnly as manager, registerAdapter } from '../../../../bridge/host/manager.js';
import { createConfigService } from '../../../../configuration/service.js';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { acpHostEndpoint } from '../../../../runtime/acp/host-protocol.js';
import { detachSharedAcpHostClient, tryConnectExistingAcpHost } from '../../../../runtime/acp/host-client.js';
import { JsonFileStore } from '../../../../storage/json-store.js';
import { initBridgeContext } from '../../../../bridge/host/context.js';
import { sseEvent } from '../../../../runtime/sse.js';
import type { StreamChatParams } from '../../../../runtime/contracts.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 400; i++) { if (check()) return; await delay(5); }
  assert.ok(check(), 'recovery did not reach its next state');
}

it('recovers a failed attachment once, preserves the native input, and leaves pending terminal delivery alone', { timeout: 15000 }, async t => {
  const disabled = process.env.CODELARK_ACP_HOST_DISABLE;
  process.env.CODELARK_ACP_HOST_DISABLE = '0';
  t.after(() => {
    if (disabled === undefined) delete process.env.CODELARK_ACP_HOST_DISABLE;
    else process.env.CODELARK_ACP_HOST_DISABLE = disabled;
  });
  const calls: StreamChatParams[] = [];
  let attached!: ReadableStreamDefaultController<string>;
  const store = initBridgeTestContext({ llm: { streamChat(params) {
    calls.push(params);
    return new ReadableStream({ start(controller) {
      if (calls.length === 1) {
        controller.enqueue(sseEvent('error', 'fixture transport unavailable'));
        controller.enqueue(sseEvent('result', { outcome: 'failed' }));
        controller.close();
      } else {
        attached = controller;
        controller.enqueue(sseEvent('status', { session_id: 'native' }));
      }
    } });
  } } });
  manager.resetStateForTests();
  const session = store.createSession('ACP recovery', 'model', undefined, os.tmpdir());
  store.updateSession(session.id, { runtime: { activeRuntime: 'cursor', cursor: { provider: 'acp', sessionProvider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { cursor: { provider: 'acp' } } });
  const address = { channelType: 'feishu', chatId: 'oc_acp_recovery' };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  registerAdapter(new RecordingAdapter());
  const state = (globalThis as any).__bridge_manager__;
  state.running = true;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-reattach-story-'));
  let finishNative!: () => void;
  const nativeWait = new Promise<void>(resolve => { finishNative = resolve; });
  let nativePrompts = 0;
  const server = await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => ({
    connected: true, async request<T>(method: string): Promise<T> {
      if (method === 'session/new') return { sessionId: 'native' } as T;
      if (method === 'session/prompt') { nativePrompts++; await nativeWait; return { stopReason: 'end_turn' } as T; }
      return {} as T;
    },
    notify() {}, respond() {}, reject() {}, onMessage() { return () => {}; }, onDisconnect() { return () => {}; }, close() {},
  }) });
  const host = await tryConnectExistingAcpHost(home); assert.ok(host);
  t.after(async () => {
    state.running = false;
    try { attached?.close(); } catch { /* already completed */ }
    finishNative();
    detachSharedAcpHostClient();
    await server.close(true);
    manager.resetStateForTests();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const sessionKey = `cursor:${session.id}`;
  await host.ensureSession({ sessionKey, runtime: 'cursor', bridgeSessionId: session.id, executable: 'fixture', args: [], cwd: home,
    label: 'Test', fingerprint: 'test', initializeParams: { protocolVersion: 1 } });
  const { turn } = await host.startTurn({ sessionKey, prompt: [{ type: 'text', text: 'original' }],
    meta: { runtime: 'cursor', bridgeSessionId: session.id, channelType: address.channelType, chatId: address.chatId, userText: 'original' } });
  await manager.schedulePersistentAcpTurnReattachments();
  await until(() => calls.length === 1 && state.activeTasks.size === 0);
  assert.equal((await host.getTurn(turn.turnId))?.acked, false);
  await manager.schedulePersistentAcpTurnReattachments(true);
  await until(() => calls.length === 2 && state.activeTasks.size === 1);
  await Promise.all([manager.schedulePersistentAcpTurnReattachments(true), manager.schedulePersistentAcpTurnReattachments(true)]);
  assert.equal(calls.length, 2, 'concurrent scans must not duplicate the active attachment');
  assert(calls.every(call => call.reattachAcpTurnId === turn.turnId));
  assert.equal(nativePrompts, 1, 'attachment never repeats the native prompt');
  finishNative();
  await until(() => !host.getCachedSession(sessionKey)?.activeTurnId);
  attached.enqueue(sseEvent('result', { outcome: 'completed' })); attached.close();
  await until(() => state.activeTasks.size === 0);
  // Simulate a terminal card still waiting for its delivery acknowledgement.
  const terminal = { ...(await host.getTurn(turn.turnId))!, status: 'completed' as const, acked: false };
  t.mock.method(host, 'listUnackedTurns', async () => [terminal]);
  await manager.schedulePersistentAcpTurnReattachments(true);
  assert.equal(calls.length, 2);
});

it('reattachPersistentAcpTurns preserves chatKind/userId and wires onTurnSettled when the reattached turn finishes', { timeout: 15000 }, async t => {
  const disabled = process.env.CODELARK_ACP_HOST_DISABLE;
  process.env.CODELARK_ACP_HOST_DISABLE = '0';
  t.after(() => {
    if (disabled === undefined) delete process.env.CODELARK_ACP_HOST_DISABLE;
    else process.env.CODELARK_ACP_HOST_DISABLE = disabled;
  });

  let attached!: ReadableStreamDefaultController<string>;
  const store = initBridgeTestContext({ llm: { streamChat() {
    return new ReadableStream({ start(controller) {
      attached = controller;
      controller.enqueue(sseEvent('status', { session_id: 'native-reattach-settled' }));
    } });
  } } });
  manager.resetStateForTests();
  const session = store.createSession('ACP reattach settled', 'model', undefined, os.tmpdir());
  store.updateSession(session.id, { runtime: { activeRuntime: 'agy', agy: { provider: 'acp' } } });
  const address = { channelType: 'feishu', chatId: 'oc_acp_reattach_settled', chatKind: 'group' as const, userId: 'ou_reattach_user' };
  store.upsertChannelChat({
    channelType: address.channelType,
    chatId: address.chatId,
    chatKind: address.chatKind,
    chatUserId: address.userId,
    bridgeSessionId: session.id,
  });

  const settledCalls: Array<{ chatId: string; chatKind?: string; chatUserId?: string; inputMessageIds: string[]; isAutomatedWave: boolean; status: string }> = [];
  manager.setInteractiveTurnSettledHandlerForTests((_adapter, binding, _streamKey, _messageId, context) => {
    settledCalls.push({
      chatId: binding.chatId,
      chatKind: binding.chatKind,
      chatUserId: binding.chatUserId,
      inputMessageIds: context.inputMessageIds,
      isAutomatedWave: context.isAutomatedWave,
      status: context.status,
    });
  });

  const adapter = new RecordingAdapter();
  const deliveredAddresses: Array<{ chatKind?: string; userId?: string }> = [];
  const origSend = adapter.send.bind(adapter);
  adapter.send = async (outbound) => {
    deliveredAddresses.push({ chatKind: outbound.address.chatKind, userId: outbound.address.userId });
    return origSend(outbound);
  };
  registerAdapter(adapter);
  const state = (globalThis as any).__bridge_manager__;
  state.running = true;

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-reattach-settled-'));
  let finishNative!: () => void;
  const nativeWait = new Promise<void>(resolve => { finishNative = resolve; });
  const server = await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => ({
    connected: true, async request<T>(method: string): Promise<T> {
      if (method === 'session/new') return { sessionId: 'native-reattach-settled' } as T;
      if (method === 'session/prompt') { await nativeWait; return { stopReason: 'end_turn' } as T; }
      return {} as T;
    },
    notify() {}, respond() {}, reject() {}, onMessage() { return () => {}; }, onDisconnect() { return () => {}; }, close() {},
  }) });
  const host = await tryConnectExistingAcpHost(home); assert.ok(host);
  t.after(async () => {
    state.running = false;
    try { attached?.close(); } catch { /* already completed */ }
    finishNative();
    detachSharedAcpHostClient();
    await server.close(true);
    manager.resetStateForTests();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const sessionKey = `agy:${session.id}`;
  await host.ensureSession({ sessionKey, runtime: 'agy', bridgeSessionId: session.id, executable: 'fixture', args: [], cwd: home,
    label: 'Agy', fingerprint: 'agy-test', initializeParams: { protocolVersion: 1 } });
  await host.startTurn({ sessionKey, prompt: [{ type: 'text', text: '恢复后继续' }],
    meta: {
      runtime: 'agy',
      bridgeSessionId: session.id,
      channelType: address.channelType,
      chatId: address.chatId,
      requestMessageId: 'om_orig_reattach_1',
      userText: '恢复后继续',
    } });

  await manager.schedulePersistentAcpTurnReattachments();
  await until(() => Boolean(attached) && state.activeTasks.size === 1);

  finishNative();
  attached.enqueue(sseEvent('text', '重启恢复后的最终回复'));
  attached.enqueue(sseEvent('result', { outcome: 'completed' }));
  attached.close();
  await until(() => settledCalls.length === 1);

  assert.equal(settledCalls[0]!.chatId, 'oc_acp_reattach_settled');
  assert.equal(settledCalls[0]!.chatKind, 'group');
  assert.equal(settledCalls[0]!.chatUserId, 'ou_reattach_user');
  assert.deepEqual(settledCalls[0]!.inputMessageIds, ['om_orig_reattach_1']);
  assert.equal(settledCalls[0]!.isAutomatedWave, false);
  assert.equal(settledCalls[0]!.status, 'completed');
  assert.ok(
    deliveredAddresses.some((addr) => addr.chatKind === 'group' && addr.userId === 'ou_reattach_user'),
    'reattached synthetic message should preserve binding chatKind and userId',
  );
});

it('cold startup retains both bound Doubao identities and loads cloud observers without new prompts', { timeout: 15000 }, async t => {
  const disabled = process.env.CODELARK_ACP_HOST_DISABLE;
  process.env.CODELARK_ACP_HOST_DISABLE = '0';
  resetBridgeTestState();
  const store = initBridgeTestContext();
  manager.resetStateForTests();
  const targets = ['tbs2', 'tbs3'].map(name => {
    const session = store.createSession(name, 'model', undefined, os.tmpdir());
    store.updateSession(session.id, { runtime: { activeRuntime: 'doubao', doubao: { sessionId: `native-${name}`, cwd: os.tmpdir(), provider: 'acp' } } });
    store.upsertChannelChat({ channelType: 'feishu', chatId: `oc_${name}`, bridgeSessionId: session.id });
    return session.id;
  });
  // Creating the restarted store runs the production startup migration first.
  const restartedStore = new JsonFileStore(new Map());
  initBridgeContext({ store: restartedStore, llm: { streamChat() { throw new Error('observer recovery must not submit a prompt'); } },
    permissions: { resolvePendingPermission: () => false }, lifecycle: {} });
  registerAdapter(new RecordingAdapter());
  const state = (globalThis as any).__bridge_manager__;
  state.running = true;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-cloud-cold-'));
  const loaded: string[] = [];
  let prompts = 0;
  const server = await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => ({
    connected: true, async request<T>(method: string, params: any): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: { loadSession: true } } as T;
      if (method === 'session/load') loaded.push(params.sessionId);
      if (method === 'session/new' || method === 'session/prompt') prompts++;
      return {} as T;
    },
    notify() {}, respond() {}, reject() {}, onMessage() { return () => {}; }, onDisconnect() { return () => {}; }, close() {},
  }) });
  t.after(async () => {
    state.running = false;
    detachSharedAcpHostClient();
    await server.close(true);
    manager.resetStateForTests();
    fs.rmSync(home, { recursive: true, force: true });
    if (disabled === undefined) delete process.env.CODELARK_ACP_HOST_DISABLE;
    else process.env.CODELARK_ACP_HOST_DISABLE = disabled;
  });
  const host = await tryConnectExistingAcpHost(home); assert.ok(host);
  await manager.schedulePersistentAcpTurnReattachments();
  assert.deepEqual(loaded.sort(), ['native-tbs2', 'native-tbs3']);
  assert.equal(prompts, 0);
  for (const id of targets) assert.equal((await host.getSessionStatus(`doubao:${id}`))?.connected, true);
  await manager.schedulePersistentAcpTurnReattachments(true);
  assert.equal(loaded.length, 2, 'periodic scans reuse the connected native observers');
  assert.equal(prompts, 0);
});
