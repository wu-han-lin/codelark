import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { FeishuAdapter } from '../../../../channels/feishu/adapter.js';
import { conciseProgressHistory } from '../../../../shared/progress/concise.js';
import type { StreamingHistoryItem } from '../../../../domain/progress.js';
import { conciseHistory } from '../../../../bridge/turn/concise.js';

const chat = 'timeout-chat';
const stream = 'timeout-stream';
const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

it('overwrites one concise card across many atomic units and preserves eviction across handoff', { timeout: 20_000 }, async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  const history: StreamingHistoryItem[] = [];
  try {
    f.adapter.onStreamMetadata(chat, { concise: true, title: 'Concise window' }, stream);
    for (let index = 0; index < 30; index++) {
      history.push({ type: 'markdown', role: 'assistant', elementId: `note_${index}`,
        content: `COMMENTARY_${index}_END ` + '中文进展'.repeat(10) });
      history.push({ type: 'tool_panel', tools: [{ id: `tool-${index}`, name: 'Bash', status: 'complete',
        input: `echo TOOL_${index}_END`, output: '中文输出'.repeat(10), showOutput: true }] });
      f.adapter.onStreamHistory(chat, history, stream);
      if (index === 0) f.adapter.onMirrorStreamStart(chat, stream);
      await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
      await f.internal.flushCardUpdate(stream);
      assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
    }
    const evicted = new Set(f.state().conciseEvicted);
    assert.ok(evicted.size > 0);
    const running = JSON.parse(f.requests.findLast(r => r.kind === 'update')!.payload.data.card.data);
    assert.match(JSON.stringify(running), /COMMENTARY_29_END/);
    assert.match(JSON.stringify(running), /TOOL_29_END/);
    assert.doesNotMatch(JSON.stringify(running), /COMMENTARY_0_END|TOOL_0_END/);
    const handoff = await f.adapter.takeRuntimeHandoff();
    f.adapter.restoreRuntimeHandoff(handoff);
    assert.deepEqual(f.state().conciseEvicted, evicted);
    const terminal = conciseHistory('WINDOW_FINAL', undefined, history);
    f.adapter.onStreamHistory(chat, terminal, stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'WINDOW_FINAL', stream), true);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
    const final = JSON.parse(f.requests.findLast(r => r.kind === 'update')!.payload.data.card.data);
    const serialized = JSON.stringify(final);
    assert.ok(Buffer.byteLength(serialized) <= 30000);
    assert.match(serialized, /COMMENTARY_29_END/);
    assert.match(serialized, /TOOL_29_END/);
    assert.match(serialized, /WINDOW_FINAL/);
    assert.doesNotMatch(serialized, /COMMENTARY_0_END|TOOL_0_END/);
    assert.equal(final.header.template, 'grey');
    for (const request of f.requests.filter(r => r.kind === 'create' || r.kind === 'update')) {
      const body = request.kind === 'create' ? request.payload.data.data : request.payload.data.card.data;
      assert.ok(Buffer.byteLength(body) <= 30000, `${request.kind} exceeded budget`);
    }
  } finally { f.cleanup(); }
});

it('delivers an oversized concise final answer across complete bounded terminal cards', { timeout: 20_000 }, async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  try {
    f.adapter.onStreamMetadata(chat, { concise: true, title: 'Concise final',
      userPrompt: { text: '问题'.repeat(3000) }, goalStatus: { status: 'active', objective: '目标'.repeat(3000) } }, stream);
    const process: StreamingHistoryItem[] = [{ type: 'markdown', role: 'assistant', content: 'LATEST_PROCESS' }];
    f.adapter.onStreamHistory(chat, process, stream);
    f.adapter.onMirrorStreamStart(chat, stream);
    await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
    const answer = Array.from({ length: 1200 }, (_, i) => `FINAL_ROW_${i}_END 中文答复`).join('\n');
    f.adapter.onStreamHistory(chat, conciseHistory(answer, undefined, process), stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', answer, stream), true);
    const cards = new Map<string, any>();
    for (const request of f.requests.filter(r => r.kind === 'update')) {
      const json = request.payload.data.card.data;
      assert.ok(Buffer.byteLength(json) <= 30000);
      cards.set(request.payload.path.card_id, JSON.parse(json));
    }
    assert.ok(cards.size > 1);
    const delivered = [...cards.values()].map(card => JSON.stringify(card)).join('\n');
    for (let index = 0; index < 1200; index++) {
      assert.equal(delivered.split(`FINAL_ROW_${index}_END`).length - 1, 1, `row ${index} must occur exactly once`);
    }
    assert.match(delivered, /LATEST_PROCESS/);
    for (const card of cards.values()) assert.equal(card.header.template, 'grey');
  } finally { f.cleanup(); }
});

it('uses the native budget for updates and finalization while keeping goal and prompt space', async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  try {
    f.adapter.onStreamMetadata(chat, { concise: true, title: 'Native capacity',
      userPrompt: { text: '问题'.repeat(300) }, goalStatus: { status: 'active', objective: '目标'.repeat(300) } }, stream);
    const history: StreamingHistoryItem[] = [{ type: 'markdown', role: 'assistant', content: 'PROGRESS ' + '中文'.repeat(10000) }];
    f.adapter.onStreamHistory(chat, history, stream);
    f.adapter.onMirrorStreamStart(chat, stream);
    await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
    await f.internal.flushCardUpdate(stream);
    const answer = 'LONG_ANSWER_START ' + '中文'.repeat(3200) + ' LONG_ANSWER_END';
    f.adapter.onStreamHistory(chat, conciseHistory(answer, undefined, history), stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', answer, stream), true);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
    const final = f.requests.findLast(r => r.kind === 'update')!.payload.data.card.data;
    assert.ok(Buffer.byteLength(final) > 18000);
    assert.ok(Buffer.byteLength(final) < 30000);
    assert.ok(final.includes(answer));
    assert.match(final, /concise_goal/);
    assert.match(final, /concise_user_prompt/);
    assert.equal(JSON.parse(final).header.template, 'grey');
  } finally { f.cleanup(); }
});

it('adopts the session header when an input card is created before mirror metadata', async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  const gate = deferred();
  const create = f.internal.restClient.cardkit.v1.card.create;
  let entered = 0;
  let firstPayload: { data: { data: string } } | undefined;
  const started = deferred();
  f.internal.restClient.cardkit.v1.card.create = async (payload: { data: { data: string } }) => {
    entered += 1;
    if (entered === 1) {
      firstPayload = payload;
      started.resolve();
      await gate.promise;
    }
    return create(payload);
  };
  try {
    f.adapter.onInputAccepted(chat, 'om_live', {
      userPrompt: { messageId: 'om_live', text: '看这个文件' },
    });
    await started.promise;
    const created = JSON.parse(firstPayload!.data.data);
    assert.equal(created.header, undefined);
    f.adapter.onStreamMetadata(chat, {
      title: '[codelark]agentic-midtrain-summary',
      tags: ['codex', 'effort:high', 'model:gpt-6-astra', 'bridge_id:42abf6c2', 'mirror'],
    }, stream);
    f.adapter.onStreamInput(chat, 'om_live', stream);
    gate.resolve();
    await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
    const key = f.internal.resolveStreamKey(chat, stream);
    await f.internal.awaitCardFlushCompletion(key, 1000);
    await f.internal.flushCardUpdate(key);
    const state = f.internal.activeCards.get(key);
    assert.equal(state.metadata.title, '[codelark]agentic-midtrain-summary');
    assert.equal(state.metadata.userPrompt.text, '看这个文件');
    const card = JSON.parse(f.requests.filter(r => r.kind === 'update' && r.payload.path.card_id === state.cardId).at(-1)!.payload.data.card.data);
    assert.equal(card.header.title.content, '[codelark]agentic-midtrain-summary');
    assert.ok(card.header.text_tag_list.some((tag: { text: { content: string } }) => tag.text.content === 'bridge_id:42abf6c2'));
    assert.ok(card.header.text_tag_list.some((tag: { text: { content: string } }) => tag.text.content === 'mirror'));
    assert.match(card.body.elements[0].content, /codex/);
    assert.match(card.body.elements[0].content, /effort:high/);
    assert.match(card.body.elements[0].content, /model:gpt-6-astra/);
    f.adapter.onInputAccepted(chat, 'om_live', {});
    await f.internal.flushCardUpdate(key);
    assert.equal(f.internal.activeCards.get(key).metadata.title, '[codelark]agentic-midtrain-summary');
  } finally {
    gate.resolve();
    f.cleanup();
  }
});

it('locks concise prompts through queued inputs, goal changes, stale snapshots and finalization', async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  try {
    const first = { messageId: 'om_prompt_a', text: 'PROMPT_A' };
    const second = { messageId: 'om_prompt_b', text: 'PROMPT_B' };
    f.adapter.onInputAccepted(chat, first.messageId, { concise: true, userPrompt: first });
    f.adapter.onInputAccepted(chat, second.messageId, { concise: true, userPrompt: second });
    await until(() => f.internal.activeCards.size === 2);
    const created = f.requests.filter(r => r.kind === 'create');
    assert.match(JSON.stringify(created[0]), /PROMPT_A/);
    assert.doesNotMatch(JSON.stringify(created[0]), /PROMPT_B/);
    assert.match(JSON.stringify(created[1]), /PROMPT_B/);
    f.adapter.onStreamInput(chat, first.messageId, stream);
    f.adapter.onStreamMetadata(chat, { concise: true, userPrompt: first,
      goalStatus: { status: 'active', objective: 'GOAL_A' } }, stream);
    await f.internal.flushCardUpdate(f.internal.resolveStreamKey(chat, stream));
    f.adapter.onStreamInput(chat, second.messageId, stream);
    f.adapter.onStreamMetadata(chat, { concise: true, userPrompt: second,
      goalStatus: { status: 'complete', objective: 'GOAL_B' } }, stream);
    f.adapter.onStreamMetadata(chat, { concise: true, userPrompt: first,
      goalStatus: { status: 'active', objective: 'STALE_GOAL' } }, stream);
    f.adapter.onStreamMetadata(chat, { concise: true, toolCallCount: 3 }, stream);
    await Promise.all(f.internal.inputCardClosures.values());
    const handoff = await f.adapter.takeRuntimeHandoff();
    f.adapter.restoreRuntimeHandoff(handoff);
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'SECOND_FINAL' }], stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'SECOND_FINAL', stream), true);
    const finalA = f.requests.findLast(r => r.kind === 'update' && r.payload.path.card_id === 'card-1');
    const finalB = f.requests.findLast(r => r.kind === 'update' && r.payload.path.card_id === 'card-2');
    assert.match(JSON.stringify(finalA), /PROMPT_A/);
    assert.doesNotMatch(JSON.stringify(finalA), /PROMPT_B|GOAL_B|SECOND_FINAL/);
    assert.match(JSON.stringify(finalB), /PROMPT_B/);
    assert.match(JSON.stringify(finalB), /GOAL_B/);
    assert.doesNotMatch(JSON.stringify(finalB), /PROMPT_A|GOAL_A|STALE_GOAL/);
  } finally { f.cleanup(); }
});

for (const concise of [true, false]) {
  it(`reserves cards before native consumption and routes replies by input ID (concise=${concise})`, { timeout: 5_000 }, async () => {
    const f = fixture(0);
    try {
      f.adapter.onStreamMetadata(chat, { concise, userMessageCount: 0 }, stream);
      f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'OLD GOAL' }], stream);
      await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
      f.adapter.onInputAccepted(chat, 'om_first', { concise });
      await f.continuationStarted.promise;
      f.adapter.onInputAccepted(chat, 'om_second', { concise });
      f.adapter.onInputAccepted(chat, 'om_second', { concise });
      f.releaseContinuation.resolve();
      await until(() => f.internal.activeCards.size === 3);
      assert.equal(f.requests.filter(r => r.kind === 'create').length, 3, 'cards exist without any native user history');
      const first = { type: 'markdown' as const, role: 'user' as const, content: 'same', inputMessageId: 'om_first' };
      const second = { ...first, inputMessageId: 'om_second' };
      f.adapter.onStreamInput(chat, 'om_first', stream);
      f.adapter.onStreamMetadata(chat, { concise, userMessageCount: 1 }, stream);
      const firstDetailsId = f.internal.pendingStreamMetadata.get(f.internal.resolveStreamKey(chat, stream))?.toolDetailsId;
      f.adapter.onStreamHistory(chat, concise ? conciseProgressHistory(1) : [first], stream);
      assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream), 'message-2');
      f.adapter.onStreamInput(chat, 'om_second', stream);
      f.adapter.onStreamMetadata(chat, { concise, userMessageCount: 2 }, stream);
      if (concise) assert.equal(f.internal.pendingStreamMetadata.get(f.internal.resolveStreamKey(chat, stream))?.toolDetailsId,
        firstDetailsId, 'one native turn keeps one shared tool detail view');
      f.adapter.onStreamHistory(chat, concise ? conciseProgressHistory(2) : [first, second], stream);
      f.adapter.onStreamHistory(chat, [first, { type: 'markdown', role: 'assistant', content: 'STALE SNAPSHOT' }], stream);
      const answer = { type: 'markdown' as const, role: 'assistant' as const, content: 'SECOND FINAL',
        forkSource: { sessionId: 's', threadId: 't', signature: 'a'.repeat(40) } };
      f.adapter.onStreamHistory(chat, concise ? [answer] : [first, second, answer], stream);
      assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream), 'message-3');
      assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'SECOND FINAL', stream), true);
      await Promise.all(f.internal.inputCardClosures.values());
      assert.equal(f.requests.filter(r => r.kind === 'create').length, 3, 'history replay cannot create duplicate cards');
      assert.ok(f.requests.some(r => r.kind === 'update' && r.payload.path.card_id === 'card-3' && JSON.stringify(r.payload).includes('SECOND FINAL')));
      const final = f.requests.findLast(r => r.kind === 'update' && r.payload.path.card_id === 'card-3')!;
      assert.doesNotMatch(JSON.stringify(final), /STALE SNAPSHOT|OLD GOAL/);
      for (const request of f.requests.filter(r => ['card-1', 'card-2'].includes(r.payload.path?.card_id))) {
        assert.doesNotMatch(JSON.stringify(request), /SECOND FINAL/);
      }
      f.adapter.onInputAccepted(chat, 'om_second', { concise });
      await nextTurn();
      assert.equal(f.requests.filter(r => r.kind === 'create').length, 3, 'duplicate delivery after completion is harmless');
    } finally { f.cleanup(); }
  });
}

it('binds tool details received while a reserved card is still being created', { timeout: 5_000 }, async () => {
  const f = fixture(0);
  const bindings: Array<[string, string]> = [];
  f.internal.toolDetailsStore.bindMessage = (id: string, messageId: string) => bindings.push([id, messageId]);
  try {
    f.adapter.onInputAccepted(chat, 'om_before', { concise: true });
    await until(() => f.internal.activeCards.size === 1);
    f.adapter.onInputAccepted(chat, 'om_details', { concise: true });
    await f.continuationStarted.promise;
    f.adapter.onStreamInput(chat, 'om_details', stream);
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 1 }, stream);
    const id = f.internal.pendingStreamMetadata.get(f.internal.resolveStreamKey(chat, stream)).toolDetailsId;
    assert.ok(id);
    f.releaseContinuation.resolve();
    assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream), 'message-2');
    assert.ok(bindings.some(([detailsId, messageId]) => detailsId === id && messageId === 'message-2'));
    await f.adapter.onStreamEnd(chat, 'completed', 'DONE', stream);
  } finally { f.cleanup(); }
});

it('keeps completion on the consumed input while a later input is still queued', { timeout: 5_000 }, async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  try {
    f.adapter.onInputAccepted(chat, 'om_consumed', { concise: true });
    f.adapter.onInputAccepted(chat, 'om_queued', { concise: true });
    await until(() => f.internal.activeCards.size === 2);
    f.adapter.onStreamInput(chat, 'om_consumed', 'native-one');
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'FIRST FINAL' }], 'native-one');
    assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, 'native-one'), 'message-1');
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'FIRST FINAL', 'native-one'), true);
    assert.equal(f.internal.activeCards.size, 1, 'queued receipt survives prior native completion');
    f.adapter.onStreamInput(chat, 'om_queued', 'native-two');
    assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, 'native-two'), 'message-2');
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'SECOND FINAL', 'native-two'), true);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 2);
    for (const request of f.requests.filter(r => r.payload.path?.card_id === 'card-2')) {
      assert.doesNotMatch(JSON.stringify(request), /FIRST FINAL/);
    }
  } finally { f.cleanup(); }
});

it('adopts a native receipt before acceptance returns, including finalization during creation', { timeout: 5_000 }, async () => {
  const f = fixture(0);
  try {
    f.adapter.onStreamInput(chat, 'om_race', stream);
    f.adapter.onInputAccepted(chat, 'om_race', { concise: true });
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 1 }, stream);
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'FAST FINAL' }], stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'FAST FINAL', stream), true);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
    assert.match(JSON.stringify(f.requests.findLast(r => r.kind === 'update')), /FAST FINAL/);
  } finally { f.cleanup(); }
});

it('preserves pending input cards and routing across an adapter handoff', { timeout: 5_000 }, async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  try {
    f.adapter.onInputAccepted(chat, 'om_handoff', { concise: true });
    f.adapter.onStreamInput(chat, 'om_handoff', stream);
    const handoff = await f.adapter.takeRuntimeHandoff();
    f.adapter.restoreRuntimeHandoff(handoff);
    f.adapter.onInputAccepted(chat, 'om_handoff', { concise: true });
    assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream), 'message-1');
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'AFTER HANDOFF' }], stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'AFTER HANDOFF', stream), true);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
  } finally { f.cleanup(); }
});

it('waits for an old in-flight flush before freezing without sending the new answer to that card', { timeout: 5_000 }, async () => {
  const f = fixture(0);
  const started = deferred();
  const release = deferred();
  f.releaseContinuation.resolve();
  let held = false;
  const content = f.internal.restClient.cardkit.v1.cardElement.content;
  f.internal.restClient.cardkit.v1.cardElement.content = async (payload: any) => {
    if (!held && payload.path.card_id === 'card-1' && payload.data.content === 'OLD FLUSH') {
      held = true;
      started.resolve();
      await release.promise;
    }
    return content(payload);
  };
  try {
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 0 }, stream);
    f.adapter.onStreamHistory(chat, conciseProgressHistory(0), stream);
    await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
    f.adapter.onStreamStatus(chat, 'OLD FLUSH', stream);
    await started.promise;
    f.adapter.onInputAccepted(chat, 'om_during_flush', { concise: true });
    f.adapter.onStreamInput(chat, 'om_during_flush', stream);
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 1 }, stream);
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'NEW FINAL' }], stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'NEW FINAL', stream), true);
    assert.equal(f.requests.some(r => r.kind === 'settings' && r.payload.path.card_id === 'card-1'), false);
    release.resolve();
    await Promise.all(f.internal.inputCardClosures.values());
    assert.ok(f.requests.some(r => r.kind === 'update' && r.payload.path.card_id === 'card-1'));
    for (const request of f.requests.filter(r => r.payload.path?.card_id === 'card-1')) {
      assert.doesNotMatch(JSON.stringify(request), /NEW FINAL/);
    }
 } finally { release.resolve(); f.cleanup(); }
});
it('withdraws an empty mirror card when a precreated input card takes over the turn', async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  const deleted: string[] = [];
  f.internal.restClient.im.message.delete = async (payload: { path: { message_id: string } }) => {
    deleted.push(payload.path.message_id);
    return { code: 0 };
  };
  try {
    f.adapter.onStreamMetadata(chat, { concise: true }, stream);
    f.adapter.onMirrorStreamStart(chat, stream);
    assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream), 'message-1');
    f.adapter.onStreamInput(chat, 'om_live', stream);
    await Promise.all(f.internal.inputCardClosures.values());
    assert.deepEqual(deleted, ['message-1']);
    assert.equal(f.requests.some(request => JSON.stringify(request).includes('已续接到下一条')), false);
    assert.equal(await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream), 'message-2');
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'LIVE_ANSWER' }], stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'LIVE_ANSWER', stream), true);
    const finalCard = f.requests.findLast(request => request.kind === 'update');
    assert.ok(finalCard);
    assert.equal(finalCard.payload.path.card_id, 'card-2');
    assert.match(finalCard.payload.data.card.data, /LIVE_ANSWER/);
  } finally { f.cleanup(); }
});

it('does not deliver a mirror card handed to an input card before the message is sent', async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  const gate = deferred();
  const entered = deferred();
  const create = f.internal.restClient.cardkit.v1.card.create;
  const send = f.internal.restClient.im.message.create;
  let calls = 0;
  let sent = 0;
  f.internal.restClient.im.message.create = async (...args: unknown[]) => {
    sent += 1;
    return send(...args);
  };
  f.internal.restClient.cardkit.v1.card.create = async (payload: unknown) => {
    calls += 1;
    if (calls === 1) {
      entered.resolve();
      await gate.promise;
    }
    return create(payload);
  };
  try {
    f.adapter.onStreamMetadata(chat, { concise: true }, stream);
    f.adapter.onMirrorStreamStart(chat, stream);
    await entered.promise;
    f.adapter.onStreamInput(chat, 'om_early', stream);
    gate.resolve();
    const live = await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
    await Promise.all(f.internal.inputCardClosures.values());
    assert.equal(sent, 1);
    assert.equal(live, 'message-2');
    assert.equal(f.requests.some(request => JSON.stringify(request).includes('已续接到下一条')), false);
  } finally { gate.resolve(); f.cleanup(); }
});

it('keeps a mirror card that already shows an answer when the next input takes over', async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  const deleted: string[] = [];
  f.internal.restClient.im.message.delete = async (payload: { path: { message_id: string } }) => {
    deleted.push(payload.path.message_id);
    return { code: 0 };
  };
  try {
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'VISIBLE_PROGRESS' }], stream);
    await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
    f.adapter.onStreamInput(chat, 'om_next', stream);
    await Promise.all(f.internal.inputCardClosures.values());
    assert.deepEqual(deleted, []);
    assert.ok(f.requests.some(request => JSON.stringify(request).includes('已续接到下一条')));
    assert.ok(f.requests.some(request => request.payload.path?.card_id === 'card-1' && JSON.stringify(request).includes('VISIBLE_PROGRESS')));
  } finally { f.cleanup(); }
});

it('still labels an empty mirror card continued when withdrawing it fails', async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  f.internal.restClient.im.message.delete = async () => ({ code: 999, msg: 'denied' });
  try {
    f.adapter.onStreamMetadata(chat, { concise: true }, stream);
    f.adapter.onMirrorStreamStart(chat, stream);
    await f.adapter.waitForStructuredStreamingUiMessageId(chat, stream);
    f.adapter.onStreamInput(chat, 'om_denied', stream);
    await Promise.all(f.internal.inputCardClosures.values());
    assert.ok(f.requests.some(request => JSON.stringify(request).includes('已续接到下一条')));
  } finally { f.cleanup(); }
});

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

it('splits the first human input after a zero-input automatic turn, including finalization', { timeout: 5_000 }, async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  try {
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 0 }, stream);
    f.adapter.onStreamHistory(chat, conciseProgressHistory(2), stream);
    await f.internal.waitForStructuredStreamingUiMessageId(chat, stream);
    assert.equal(f.state().userMessageCount, 0);
    for (let i = 0; i < 3; i++) {
      f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 0 }, stream);
      f.adapter.onStreamHistory(chat, conciseProgressHistory(i + 3), stream);
    }
    await f.internal.awaitCardFlushCompletion(stream, 1000);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 1);
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: 1 }, stream);
    f.adapter.onStreamMetadata(chat, { concise: true, toolCallCount: 5 }, stream);
    f.adapter.onStreamHistory(chat, [{ type: 'markdown', role: 'assistant', content: 'HUMAN FINAL' }], stream);
    assert.equal(await f.adapter.onStreamEnd(chat, 'completed', 'HUMAN FINAL', stream), true);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 2);
    assert.equal(f.requests.filter(r => r.kind === 'update').at(-1)!.payload.path.card_id, 'card-2');
    const oldCardWrites = f.requests.filter(r => r.payload.path?.card_id === 'card-1');
    assert.ok(oldCardWrites.some(r => r.kind === 'update'), 'exercise static finalization of the old automatic card');
    assert.doesNotMatch(JSON.stringify(oldCardWrites), /HUMAN FINAL/, 'a new reply must never be written above its user message');
    const finalCard = f.requests.filter(r => r.kind === 'update' && r.payload.path.card_id === 'card-2').at(-1)!;
    assert.match(finalCard.payload.data.card.data, /HUMAN FINAL/);
  } finally { f.cleanup(); }
});

for (const initialCount of [0, 1]) it(`preserves the initial count ${initialCount} while card creation is in flight`, { timeout: 5_000 }, async () => {
  const f = fixture(0);
  f.releaseContinuation.resolve();
  const firstCreate = deferred();
  const create = f.internal.restClient.cardkit.v1.card.create;
  f.internal.restClient.cardkit.v1.card.create = async (payload: unknown) => {
    await firstCreate.promise;
    return create(payload);
  };
  try {
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: initialCount }, stream);
    f.adapter.onMirrorStreamStart(chat, stream);
    await nextTurn();
    f.adapter.onStreamMetadata(chat, { concise: true, userMessageCount: initialCount + 1 }, stream);
    f.adapter.onStreamHistory(chat, conciseProgressHistory(1), stream);
    firstCreate.resolve();
    await f.internal.waitForStructuredStreamingUiMessageId(chat, stream);
    await until(() => f.state()?.cardId === 'card-2');
    await f.internal.awaitCardFlushCompletion(stream, 1000);
    assert.equal(f.requests.filter(r => r.kind === 'create').length, 2);
    assert.equal(f.state().userMessageCount, initialCount + 1);
  } finally { firstCreate.resolve(); f.cleanup(); }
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
