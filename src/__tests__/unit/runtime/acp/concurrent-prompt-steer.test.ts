import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { acpHostEndpoint } from '../../../../runtime/acp/host-protocol.js';
import { detachSharedAcpHostClient, tryConnectExistingAcpHost } from '../../../../runtime/acp/host-client.js';
import { AcpUnifiedProvider } from '../../../../runtime/acp/unified-provider.js';
import { AgyAcpPlugin } from '../../../../runtime/agy/acp-plugin.js';
import type { AcpConnection, AcpMessage } from '../../../../runtime/acp/client.js';

/**
 * Simulates agy acp concurrent session/prompt behavior:
 * when a 2nd prompt arrives, the 1st prompt immediately resolves with end_turn
 * while the real reply text is emitted under the 2nd prompt.
 */
function createConcurrentPromptFakeClient() {
  let msgHandler: ((msg: AcpMessage) => void) | undefined;
  let resolveP1!: (v: unknown) => void;
  let resolveP2!: (v: unknown) => void;
  let promptCount = 0;
  let p1Started!: () => void;
  const p1Ready = new Promise<void>((r) => { p1Started = r; });

  const client: AcpConnection = {
    connected: true,
    async request<T>(method: string): Promise<T> {
      if (method === 'initialize') return { protocolVersion: 1 } as T;
      if (method === 'session/new') return { sessionId: 'native-agy-1' } as T;
      if (method === 'session/prompt') {
        promptCount += 1;
        if (promptCount === 1) {
          p1Started();
          return new Promise<T>((resolve) => { resolveP1 = resolve as (v: unknown) => void; });
        }
        // Upon receiving the concurrent 2nd prompt, immediately resolve the 1st prompt RPC
        // while handing remaining output to the 2nd prompt.
        resolveP1({ stopReason: 'end_turn' });
        return new Promise<T>((resolve) => { resolveP2 = resolve as (v: unknown) => void; });
      }
      return {} as T;
    },
    notify() {},
    respond() {},
    reject() {},
    onMessage(fn) { msgHandler = fn; return () => { msgHandler = undefined; }; },
    onDisconnect() { return () => {}; },
    close() {},
  };

  const emitTextAndFinishP2 = (text: string) => {
    msgHandler?.({
      method: 'session/update',
      params: { sessionId: 'native-agy-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
    });
    resolveP2({ stopReason: 'end_turn' });
  };

  return { client, p1Ready, emitTextAndFinishP2 };
}

async function readAllSseEvents(stream: ReadableStream<string>): Promise<Array<{ type: string; data: unknown }>> {
  const reader = stream.getReader();
  const events: Array<{ type: string; data: unknown }> = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const line of value.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      events.push(JSON.parse(line.slice(6)));
    }
  }
  return events;
}

it('hosted acp-host turn/steer keeps turn alive when old prompt resolves early and streams steered answer', async (t) => {
  const fake = createConcurrentPromptFakeClient();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-steer-host-'));
  const socketPath = acpHostEndpoint(home);
  const server = await startAcpHostServer({ socketPath, clientFactory: async () => fake.client });
  const host = await tryConnectExistingAcpHost(home);
  assert.ok(host);
  t.after(async () => {
    detachSharedAcpHostClient();
    await server.close(true);
    fs.rmSync(home, { recursive: true, force: true });
  });

  const provider = new AcpUnifiedProvider(new AgyAcpPlugin(), undefined, { hostClient: host, executable: 'fake-agy' });
  const stream = provider.streamChat({
    prompt: '第一条问题',
    sessionId: 'sess-host-1',
    workingDirectory: home,
    agyMode: 'yolo',
    abortController: new AbortController(),
  });
  const eventsPromise = readAllSseEvents(stream);
  await fake.p1Ready;

  const steered = await provider.steer('sess-host-1', '中途追问第二条', 'om_2');
  assert.equal(steered, true);
  // Allow P1 resolution microtasks/callbacks to run and confirm the turn was not ended prematurely.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(provider.getSessionActivity('sess-host-1'), 'active');

  fake.emitTextAndFinishP2('合并后的完整回答');
  const events = await eventsPromise;
  const text = events.filter((e) => e.type === 'text').map((e) => String(e.data)).join('');
  assert.equal(text, '合并后的完整回答');
  const results = events.filter((e) => e.type === 'result');
  assert.equal(results.length, 1);
  assert.equal(JSON.parse(String(results[0]!.data)).outcome, 'completed');
});

it('hosted steer falls back to false when connected to an older acp-host without turn/steer', async () => {
  const legacyHost = {
    getSessionStatus: async () => ({ nativeSessionId: 'native-old', state: 'running' }),
    steerTurn: async () => { throw new Error('Unknown host method: turn/steer'); },
  } as any;
  const provider = new AcpUnifiedProvider(new AgyAcpPlugin(), undefined, { hostClient: legacyHost, executable: 'fake-agy' });
  assert.equal(await provider.steer('sess-old-host', '追问', 'om_legacy'), false);
});

it('direct AcpUnifiedProvider steer keeps stream open until the steered prompt resolves', async () => {
  const fake = createConcurrentPromptFakeClient();
  const provider = new AcpUnifiedProvider(new AgyAcpPlugin(), undefined, {
    useHost: false,
    clientFactory: async () => fake.client,
    executable: 'fake-agy',
  });
  const stream = provider.streamChat({
    prompt: '第一条问题',
    sessionId: 'sess-direct-1',
    workingDirectory: os.tmpdir(),
    agyMode: 'yolo',
    abortController: new AbortController(),
  });
  const eventsPromise = readAllSseEvents(stream);
  await fake.p1Ready;

  const steered = await provider.steer('sess-direct-1', '中途追问第二条', 'om_2');
  assert.equal(steered, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(provider.getSessionActivity('sess-direct-1'), 'active');

  fake.emitTextAndFinishP2('直连模式完整回答');
  const events = await eventsPromise;
  const text = events.filter((e) => e.type === 'text').map((e) => String(e.data)).join('');
  assert.equal(text, '直连模式完整回答');
  const results = events.filter((e) => e.type === 'result');
  assert.equal(results.length, 1);
  assert.equal(JSON.parse(String(results[0]!.data)).outcome, 'completed');
});
