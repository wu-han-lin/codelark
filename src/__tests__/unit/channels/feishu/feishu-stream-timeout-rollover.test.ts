import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { FeishuAdapter } from '../../../../channels/feishu/adapter.js';
import { conciseProgressHistory } from '../../../../shared/progress/concise.js';

const chat = 'timeout-chat';
const stream = 'timeout-stream';
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'fixture did not reach expected state');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

function fixture(code = 200860, failContinuation = false) {
  const continuationStarted = deferred();
  const releaseContinuation = deferred();
  const requests: Array<{ kind: string; payload: any }> = [];
  let cards = 0;
  let rejected = false;
  const adapter = new FeishuAdapter({ id: 'timeout-test', provider: 'feishu', enabled: true,
    alias: 'test', config: { appId: 'test-app', appSecret: 'test-secret', streamingEnabled: true } });
  const internal = adapter as any;
  internal.cardFlushBaseIntervalMs = 1;
  internal.cardFlushFirstFailureIntervalMs = 1;
  internal.cardFlushMaxFailureIntervalMs = 1;
  internal.cardRequestTimeoutMs = 1_000;
  internal.cardFinalizeFlushWaitExtraMs = 0;
  const record = (kind: string) => async (payload: any) => { requests.push({ kind, payload }); return {}; };
  internal.restClient = {
    cardkit: { v1: {
      card: {
        create: async (payload: any) => {
          const index = ++cards;
          requests.push({ kind: 'create', payload });
          if (index === 2) {
            continuationStarted.resolve();
            await releaseContinuation.promise;
            if (failContinuation) return { code: 500, msg: 'injected continuation failure' };
          }
          return { data: { card_id: `card-${index}` } };
        },
        update: record('update'), settings: record('settings'),
      },
      cardElement: {
        content: async (payload: any) => {
          requests.push({ kind: 'content', payload });
          if (!rejected && payload.path.card_id === 'card-1' && payload.path.element_id === 'streaming_content') {
            rejected = true;
            return { code, msg: code === 200860 ? 'card content exceeds limit' : 'card streaming timeout' };
          }
          return {};
        },
        create: record('element-create'), patch: record('patch'),
      },
    } },
    im: { message: {
      create: async () => ({ data: { message_id: `message-${cards}` } }),
      reply: async () => ({ data: { message_id: `message-${cards}` } }),
    } },
  };
  return { adapter, internal, requests, continuationStarted, releaseContinuation,
    state: () => internal.activeCards.get(stream),
    cleanup: () => { releaseContinuation.resolve(); adapter.onMessageEnd(chat, stream); },
  };
}

it('opens a new concise card for every user input even when all user text is hidden', { timeout: 5_000 }, async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  try {
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 1 }, stream);
    f.adapter.onStreamHistory(chat, conciseProgressHistory(1), stream);
    await f.internal.waitForStructuredStreamingUiMessageId(chat, stream);
    await until(() => f.state()?.userMessageCount === 1);
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 2 }, stream);
    f.adapter.onStreamHistory(chat, conciseProgressHistory(2), stream);
    await until(() => f.state()?.cardId === 'card-2');
    assert.equal(f.state().userMessageCount, 2);
    for (let i = 0; i < 3; i++) {
      f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 2 }, stream);
      f.adapter.onStreamHistory(chat, conciseProgressHistory(3 + i), stream);
    }
    await f.internal.awaitCardFlushCompletion(stream, 1000);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 2, 'tool/status updates cannot open cards');
    // Two user messages arriving in one poll still need two distinct cards.
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 4 }, stream);
    f.adapter.onStreamHistory(chat, conciseProgressHistory(5), stream);
    await until(() => f.state()?.cardId === 'card-4');
    // Finalization must drain boundaries even if the next flush is still throttled.
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 6 }, stream);
    f.adapter.onStreamMetadata(chat, { concise: true, toolCallCount: 5 }, stream);
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'FINAL' }], stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'FINAL', stream), true);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 6);
    const final = f.requests.filter(r => r.kind === 'update').at(-1)!;
    assert.equal(final.payload.path.card_id, 'card-6');
    assert.match(final.payload.data.card.data, /FINAL/);
  } finally { f.cleanup(); }
});

for (const code of [200860]) {
  it(`resumes live updates after asynchronous content error ${code} creates a continuation`, { timeout: 5_000 }, async () => {
    const f = fixture(code);
    try {
      await f.internal.createStreamingCard(chat, undefined, stream);
      f.adapter.onStreamText(chat, 'text that times out', stream);
      await f.continuationStarted.promise;
      const pending = f.state().backgroundFlushInFlight;
      assert.ok(pending, 'must exercise the background content request');
      let settled = false;
      void pending.then(() => { settled = true; });
      // Force the original request's microtasks to run while card.create is blocked.
      await nextTurn();
      f.adapter.onStreamText(chat, 'arrived during continuation creation', stream);
      f.releaseContinuation.resolve();
      await until(() => f.state().cardId === 'card-2');
      await nextTurn();
      const idle = await f.internal.awaitCardFlushCompletion(stream, 100);
      console.log('[timeout-rollover-evidence]', JSON.stringify({ code, idle, settled,
        staleBackgroundPromise: f.state().backgroundFlushInFlight === pending,
        queued: f.state().flushQueued,
        continuationWrites: f.requests.filter(r => r.payload.path?.card_id === 'card-2').length }));
      assert.equal(idle, true, 'continuation retained a settled background promise and blocked live updates');
      assert.equal(f.state().backgroundFlushInFlight, null);
      assert.ok(f.requests.some(r => r.payload.path?.card_id === 'card-2'
        && JSON.stringify(r.payload).includes('arrived during continuation creation')));

      // Updates must reach Feishu before finalization, rather than accumulating until the end.
      for (let index = 1; index <= 20; index++) {
        const text = `live progress ${index}`;
        f.adapter.onStreamText(chat, text, stream);
        await until(() => f.requests.some(r => r.payload.path?.card_id === 'card-2'
          && JSON.stringify(r.payload).includes(text)));
      }
      assert.equal(await f.internal.finalizeCard(chat, 'completed', 'done', stream), true);
      assert.equal(f.requests.filter(r => r.kind === 'create').length, 2);
    } finally { f.cleanup(); }
  });
}

it('finalization waits for payload recovery and adopts the continuation with the latest output', { timeout: 5_000 }, async () => {
  const f = fixture();
  try {
    await f.internal.createStreamingCard(chat, undefined, stream);
    f.adapter.onStreamText(chat, 'timeout', stream);
    await f.continuationStarted.promise;
    await nextTurn();
    f.adapter.onStreamText(chat, 'latest while creating', stream);
    let finalized = false;
    const result = f.internal.finalizeCard(chat, 'completed', 'final response', stream).then((value: boolean) => {
      finalized = true; return value;
    });
    await nextTurn();
    const finishedBeforeContinuation = finalized;
    f.releaseContinuation.resolve();
    assert.equal(await result, true);
    assert.equal(finishedBeforeContinuation, false, 'must not finalize the old card while recovery is still creating the new card');
    const final = f.requests.filter(r => r.kind === 'update').at(-1)!;
    assert.equal(final.payload.path.card_id, 'card-2');
    assert.match(final.payload.data.card.data, /latest while creating/);
    assert.match(final.payload.data.card.data, /final response/);
  } finally { f.cleanup(); }
});

it('releases the background request and retries the source card when continuation creation fails', { timeout: 5_000 }, async () => {
  const f = fixture(200860, true);
  try {
    await f.internal.createStreamingCard(chat, undefined, stream);
    f.adapter.onStreamText(chat, 'timeout', stream);
    await f.continuationStarted.promise;
    f.adapter.onStreamText(chat, 'latest after failed continuation', stream);
    f.releaseContinuation.resolve();
    await until(() => f.requests.some(r => r.kind === 'update'
      && JSON.stringify(r.payload).includes('latest after failed continuation')));
    assert.equal(await f.internal.awaitCardFlushCompletion(stream, 100), true);
    assert.equal(f.state().cardId, 'card-1');
  } finally { f.cleanup(); }
});

for (const code of [200850, 300309]) for (const concise of [true, false]) {
  it(`reopens the same card for ${code}, concise=${concise}, and keeps live updates running`, { timeout: 5_000 }, async () => {
    const f = fixture(code);
    try {
      f.adapter.onStreamMetadata(chat, { concise, tags: ['codex', 'effort:high'] }, stream);
      await f.internal.createStreamingCard(chat, undefined, stream);
      const original = f.state();
      const send = (n: number) => concise
        ? f.adapter.onStreamHistory(chat, conciseProgressHistory(n), stream)
        : f.adapter.onStreamText(chat, `progress ${n}`, stream);
      send(1);
      await until(() => f.requests.filter(r => r.kind === 'content').length >= 2
        && !f.state().backgroundFlushInFlight);
      for (let n = 2; n <= 4; n++) {
        send(n);
        await until(() => f.requests.some(r => r.kind === 'content'
          && r.payload.data.content.includes(concise ? `工具调用 · ${n}` : `progress ${n}`)));
        assert.equal(await f.internal.awaitCardFlushCompletion(stream, 100), true);
      }
      assert.equal(f.state(), original);
      assert.equal(f.state().messageId, 'message-1');
      assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
      const settings = f.requests.filter(r => r.kind === 'settings');
      assert.equal(settings.length, 1);
      assert.deepEqual(JSON.parse(settings[0]!.payload.data.settings), { config: { streaming_mode: true } });
      const sequences = f.requests.filter(r => r.payload.path?.card_id === 'card-1').map(r => r.payload.data.sequence);
      assert.ok(sequences.every((value, i) => i === 0 || value > sequences[i - 1]!));
      if (concise) f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'final answer' }], stream);
      assert.equal(await f.internal.finalizeCard(chat, 'completed', 'final answer', stream), true);
      assert.match(f.requests.filter(r => r.kind === 'update').at(-1)!.payload.data.card.data, /final answer/);
      assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
    } finally { f.cleanup(); }
  });
}

it('keeps recovery in flight and delivers input arriving while reopening before finalizing', { timeout: 5_000 }, async () => {
  const f = fixture(200850);
  const gate = deferred();
  const settings = f.internal.restClient.cardkit.v1.card.settings;
  f.internal.restClient.cardkit.v1.card.settings = async (payload: any) => {
    await settings(payload);
    if (JSON.parse(payload.data.settings).config?.streaming_mode) await gate.promise;
    return {};
  };
  try {
    await f.internal.createStreamingCard(chat, undefined, stream);
    f.adapter.onStreamText(chat, 'first', stream);
    await until(() => f.requests.some(r => r.kind === 'settings'));
    assert.ok(f.state().backgroundFlushInFlight);
    f.adapter.onStreamText(chat, 'latest during reopening', stream);
    let finalized = false;
    const final = f.internal.finalizeCard(chat, 'completed', 'done', stream).then((r: boolean) => { finalized = true; return r; });
    await nextTurn();
    assert.equal(finalized, false);
    gate.resolve();
    assert.equal(await final, true);
    const body = f.requests.filter(r => r.kind === 'update').at(-1)!.payload.data.card.data;
    assert.match(body, /latest during reopening/);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
  } finally { gate.resolve(); f.cleanup(); }
});

it('does not retry or reopen after terminal cleanup overtakes a delayed recovery', { timeout: 5_000 }, async () => {
  const f = fixture(200850);
  const gate = deferred();
  const settings = f.internal.restClient.cardkit.v1.card.settings;
  f.internal.restClient.cardkit.v1.card.settings = async (payload: any) => {
    await settings(payload);
    if (JSON.parse(payload.data.settings).config?.streaming_mode) await gate.promise;
    return {};
  };
  try {
    await f.internal.createStreamingCard(chat, undefined, stream);
    f.adapter.onStreamText(chat, 'first', stream);
    await until(() => f.requests.some(r => r.kind === 'settings'));
    const recovery = f.state().backgroundFlushInFlight;
    f.internal.cardRequestTimeoutMs = 10;
    assert.equal(await f.internal.finalizeCard(chat, 'completed', 'final', stream), true);
    const requestsAtFinal = f.requests.length;
    gate.resolve();
    await recovery;
    await nextTurn();
    assert.equal(f.requests.length, requestsAtFinal);
    assert.equal(f.state(), undefined);
  } finally { gate.resolve(); f.cleanup(); }
});

it('bounds retry to one, and does not reopen for payload or unknown errors', async () => {
  const f = fixture();
  try {
    await f.internal.createStreamingCard(chat, undefined, stream);
    for (const code of [200850, 200860, 500]) {
      let calls = 0;
      const before = f.requests.filter(r => r.kind === 'settings').length;
      await assert.rejects(f.internal.withStreamingCardRequest(stream, f.state(), 'card.update:streaming_refresh', async () => {
        calls++; return { code, msg: 'rejected' };
      }));
      assert.equal(calls, code === 200850 ? 2 : 1);
      assert.equal(f.requests.filter(r => r.kind === 'settings').length - before, code === 200850 ? 1 : 0);
    }
    f.state().closingStream = true;
    const before = f.requests.length;
    await assert.rejects(f.internal.withStreamingCardRequest(stream, f.state(), 'cardElement.content', async () => ({ code: 300309 })));
    assert.equal(f.requests.length, before);
  } finally { f.cleanup(); }
});

it('preserves the concise progress snapshot when a genuine payload limit still requires continuation', async () => {
  const f = fixture();
  try {
    f.adapter.onStreamMetadata(chat, { concise: true }, stream);
    await f.internal.createStreamingCard(chat, undefined, stream);
    // Start from an already rendered concise card, then freeze it as a continuation source.
    const state = f.state();
    state.historyDriven = true;
    state.renderedHistoryElementIds = ['streaming_content'];
    state.renderedHistoryElementJson = { streaming_content: JSON.stringify({ tag: 'markdown',
      element_id: 'streaming_content', content: '工具调用 · 9', text_size: 'notation' }) };
    await f.internal.finalizeRolloverSourceCard(stream, state);
    const frozen = f.requests.filter(r => r.kind === 'update').at(-1)!.payload.data.card.data;
    assert.match(frozen, /工具调用 · 9/);
    assert.doesNotMatch(frozen, /Thinking/);
  } finally { f.cleanup(); }
});
