import '../../../setup/test-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { BaseChannelAdapter, type StructuredStreamingUiActionButton, type StructuredStreamingUiMetadata } from '../../../../channels/contracts.js';
import { _testOnlyWaitForDeliveryQueuesForTests } from '../../../../channels/delivery/deliver.js';
import { initBridgeContext } from '../../../../bridge/host/context.js';
import {
  createMirrorFeedbackController,
  formatMirrorTerminalErrorDetail,
  formatMirrorTerminalErrorStatus,
} from '../../../../bridge/mirror/feedback-controller.js';
import { buildCommandCallbackData, parseCommandCallbackData } from '../../../../bridge/command/callbacks.js';
import { createMirrorSubscription } from '../../../../bridge/mirror/subscription-state.js';
import { consumeMirrorRecords } from '../../../../bridge/mirror/turns.js';
import type { InboundMessage, OutboundManualInput, OutboundMessage, RuntimeNoticeInfo, SendResult, StreamingHistoryItem, TaskProgressInfo, ToolCallInfo } from '../../../../domain/index.js';
import { JsonFileStore } from '../../../../storage/json-store.js';
import { formatFooterClockTime } from '../../../../shared/progress/footer.js';
import { buildFinalCardJson } from '../../../../channels/feishu/markdown.js';
import type { BridgeMirrorRecord } from '../../../../runtime/contracts.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('concise mirror delivery', () => {
  function setup() {
    let enabled = true;
    const adapter = new FakeMirrorFeishuAdapter();
    const completed: string[] = [];
    const controller = createMirrorFeedbackController({
      onTurnCompleted: async (_subscription, turn) => {
        assert.equal(adapter.streamEnds.at(-1)?.status, 'completed');
        completed.push(turn.streamKey);
      },
      getAdapter: () => adapter, getThreadTitle: () => 'Concise', getConciseMode: () => enabled,
      getRuntimeTags: () => ['codex', 'effort:high', 'model:gpt-6-astra'],
      nowIso: () => new Date().toISOString(), eventBatchLimit: 10, deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({ bindingId: 'b', sessionId: 's', channelType: 'feishu-default',
      chatId: 'c', threadId: 'native', filePath: 'unused', lastDeliveredAt: null });
    let serial = 0;
    const consume = (...events: Partial<BridgeMirrorRecord>[]) => consumeMirrorRecords(subscription, events.map(e => ({
      signature: (++serial).toString(16).padStart(40, '0'), timestamp: new Date().toISOString(),
      content: '', type: 'message' as const, ...e,
    })), controller.hooks);
    return { adapter, controller, subscription, consume, completed, setEnabled: (value: boolean) => { enabled = value; } };
  }

  it('forwards successful completions including active goals to the notification policy', async () => {
    const { controller, subscription, consume, completed } = setup();
    for (const status of ['interrupted', 'error', 'completed'] as const) {
      consume({ type: 'task_started' }, { role: 'user', content: status });
      const turns = consume({ type: 'task_complete', content: 'answer' });
      turns[0]!.status = status;
      await controller.deliverMirrorTurns(subscription, turns);
      assert.equal(completed.length, status === 'completed' ? 1 : 0);
    }
    consume({ type: 'task_started' }, { role: 'user', content: 'goal' }, { type: 'goal_status', goalStatus: 'active' });
    await controller.deliverMirrorTurns(subscription, consume({ type: 'task_complete', content: 'still working' }));
    assert.equal(completed.length, 2);
  });

  it('binds consumed input before streaming and retains a terminal-only answer and fork checkpoint in full mode', async () => {
    const { adapter, controller, subscription, consume, setEnabled } = setup();
    setEnabled(false);
    consume({ type: 'task_started', turnId: 'receipt-turn' },
      { role: 'user', content: 'first\n<codelark_input message_id="om_first" />' },
      { role: 'commentary', content: 'EARLIER PROGRESS' },
      { role: 'user', content: 'second\n<codelark_input message_id="om_second" />' });
    assert.equal(adapter.inputBindings.at(-1), 'om_second');
    const turns = consume({ type: 'task_complete', content: 'TERMINAL ONLY ANSWER' });
    const history = adapter.histories.at(-1)!;
    assert.equal(history.at(-1)?.type, 'markdown');
    assert.match(JSON.stringify(history.at(-1)), /TERMINAL ONLY ANSWER/);
    assert.equal(history.at(-1)?.forkSource?.signature, turns[0]!.signature);
    assert.doesNotMatch(JSON.stringify(history), /codelark_input/);
    await controller.deliverMirrorTurns(subscription, turns);
  });

  it('preserves commentary and tools in order, counts IDs once, and retains the final fork boundary', async () => {
    const { adapter, controller, subscription, consume } = setup();
    consume({ type: 'task_started', turnId: 't1' }, { role: 'user', content: 'PRIVATE_PROMPT' },
      { role: 'commentary', content: 'PRIVATE_PROGRESS' },
      { type: 'reasoning', reasoningKind: 'summary', content: 'PRIVATE_THOUGHT' },
      { type: 'tool_started', toolId: 'a', toolName: 'shell', toolInput: { command: 'PRIVATE_COMMAND' } },
      { type: 'tool_finished', toolId: 'a', toolName: 'shell', content: 'PRIVATE_OUTPUT' },
      { type: 'tool_started', toolId: 'b', toolName: 'read' },
      { type: 'context_usage', contextUsage: { modelContextWindow: 240_000, lastTokenUsage: { inputTokens: 84_000, outputTokens: 1000 } } });
    assert.ok(subscription.pendingTurn!.historyItems.length > 3);
    assert.equal(adapter.tools.length, 0);
    assert.equal(adapter.tasks.length, 0);
    assert.equal(adapter.texts.length, 0);
    assert.equal(adapter.metadata.at(-1)?.metadata.toolCallCount, 2);
    const progress = JSON.stringify(adapter.histories.at(-1));
    assert.ok(progress.indexOf('PRIVATE_PROGRESS') < progress.indexOf('PRIVATE_COMMAND'));
    assert.match(progress, /PRIVATE_OUTPUT/);
    assert.doesNotMatch(progress, /PRIVATE_THOUGHT/);
    assert.match(adapter.statuses.at(-1)!, /Context 84k.*↑84k/);
    assert.match(JSON.stringify(adapter.metadata.at(-1)), /codex.*effort:high.*model:gpt-6-astra/);
    const turns = consume({ role: 'assistant', content: 'FINAL_ONLY' }, { type: 'task_complete', content: 'FINAL_ONLY' });
    assert.equal(turns[0]!.toolDetails?.length, 2);
    assert.match(JSON.stringify(turns[0]!.toolDetails), /PRIVATE_OUTPUT/);
    assert.equal(turns[0]!.forkSource!.signature, turns[0]!.signature);
    assert.deepEqual(await controller.deliverMirrorTurns(subscription, turns), { deliveredCount: 1 });
    assert.equal(adapter.streamEnds.at(-1)!.text, 'FINAL_ONLY');
    assert.deepEqual(adapter.histories.at(-1)?.at(-1), { type: 'markdown', role: 'assistant', variant: 'final_response', content: 'FINAL_ONLY', forkSource: turns[0]!.forkSource });
    const finalCard = buildFinalCardJson('FINAL_ONLY', [], [], { status: 'done', elapsed: '2s', context: 'Context 3k' },
      'completed', [], 'c', adapter.metadata.at(-1)!.metadata, adapter.histories.at(-1));
    assert.match(finalCard, /FINAL_ONLY/);
    assert.match(finalCard, /工具调用 · 2/);
    assert.match(finalCard, /Context 3k/);
    assert.match(finalCard, /model:gpt-6-astra/);
    assert.match(finalCard, /PRIVATE_PROMPT/);
    assert.match(finalCard, /PRIVATE_PROGRESS/);
    assert.match(finalCard, /PRIVATE_COMMAND/);
    assert.match(finalCard, /PRIVATE_OUTPUT/);
    assert.doesNotMatch(finalCard, /PRIVATE_THOUGHT|拼命工作|历史记录/);
  });

  it('keeps non-Feishu mirror delivery in full mode', () => {
    const { subscription, consume } = setup();
    subscription.channelType = 'telegram';
    consume({ type: 'task_started' }, { role: 'commentary', content: 'VISIBLE_ELSEWHERE' });
    assert.equal(subscription.pendingTurn?.concise, false);
    const turns = consume({ type: 'task_complete', content: 'done' });
    assert.equal(turns[0]?.concise, false);
  });

  it('starts normal turns at their first input and keeps automatic progress at zero human inputs', () => {
    const { adapter, consume } = setup();
    consume({ type: 'task_started', turnId: 'automatic' });
    assert.equal(adapter.metadata.length, 0);
    consume({ role: 'commentary', content: 'goal continuation' });
    assert.equal(adapter.metadata.at(-1)?.metadata.userMessageCount, 0);
    for (const source of ['every', 'then']) {
      consume({ role: 'user', content: `<codelark_automated_input source="${source}">\ncheck\n</codelark_automated_input>` });
      assert.equal(adapter.metadata.at(-1)?.metadata.userMessageCount, 0);
    }
    consume({ role: 'user', content: 'human follow-up' });
    assert.equal(adapter.metadata.at(-1)?.metadata.userMessageCount, 1);
  });

  it('retains the latest prompt and receipt alongside complete process history', () => {
    const { adapter, consume } = setup();
    consume({ type: 'task_started', turnId: 'steered-turn' }, { role: 'user', content: 'FIRST_HIDDEN' });
    assert.equal(adapter.metadata.at(-1)?.metadata.userMessageCount, 1);
    consume({ role: 'commentary', content: 'hidden progress' }, { role: 'user', content: 'SECOND_HIDDEN' });
    assert.equal(adapter.metadata.at(-1)?.metadata.userMessageCount, 2);
    assert.deepEqual(adapter.metadata.at(-1)?.metadata.userPrompt, { text: 'SECOND_HIDDEN' });
    consume({ type: 'tool_started', toolId: 't', toolName: 'read' });
    assert.equal(adapter.metadata.at(-1)?.metadata.userMessageCount, 2);
    assert.match(JSON.stringify(adapter.histories.at(-1)), /FIRST_HIDDEN.*hidden progress.*SECOND_HIDDEN/);
  });

  it('keeps goal updates and the latest input at finalization without leaking an older prompt', async () => {
    const { adapter, controller, subscription, consume } = setup();
    consume({ type: 'task_started' },
      { role: 'user', content: 'FIRST\n<codelark_input message_id="om_first" />' },
      { type: 'goal_status', goalStatus: 'active', goalObjective: 'Finish the task' });
    assert.deepEqual(adapter.metadata.at(-1)?.metadata.goalStatus, { status: 'active', objective: 'Finish the task' });
    consume({ role: 'user', content: 'SECOND\n<codelark_input message_id="om_second" />' },
      { type: 'goal_status', goalStatus: 'complete', goalObjective: 'Finish the task' });
    const turns = consume({ type: 'task_complete', content: 'DONE' });
    await controller.deliverMirrorTurns(subscription, turns);
    const metadata = adapter.metadata.at(-1)!.metadata;
    assert.deepEqual(metadata.userPrompt, { messageId: 'om_second', text: 'SECOND' });
    assert.deepEqual(metadata.goalStatus, { status: 'complete', objective: 'Finish the task' });
    const card = buildFinalCardJson('DONE', [], [], null, 'completed', [], 'c', metadata);
    assert.match(card, /SECOND/);
    assert.match(card, /Goal Complete/);
    assert.doesNotMatch(card, /FIRST|codelark_input/);
  });

  it('shows an automatic goal without inventing a user prompt and clears it on a new unrelated turn', async () => {
    const { adapter, controller, subscription, consume } = setup();
    consume({ type: 'task_started' }, { type: 'goal_status', goalStatus: 'active', goalObjective: 'AUTO_GOAL' },
      { role: 'commentary', content: 'hidden' });
    assert.equal(adapter.metadata.at(-1)?.metadata.userPrompt, null);
    assert.equal(adapter.metadata.at(-1)?.metadata.goalStatus?.objective, 'AUTO_GOAL');
    await controller.deliverMirrorTurns(subscription, consume({ type: 'task_complete', content: 'PROGRESS' }));
    consume({ type: 'task_started' }, { role: 'user', content: 'NEW_HUMAN' });
    assert.equal(adapter.metadata.at(-1)?.metadata.goalStatus, null);
    assert.equal(adapter.metadata.at(-1)?.metadata.userPrompt?.text, 'NEW_HUMAN');
  });

  it('pins mode for the current turn and restores full events on the next turn after off', async () => {
    const { adapter, controller, subscription, consume, setEnabled } = setup();
    consume({ type: 'task_started', turnId: 'one' }, { role: 'user', content: 'one' });
    setEnabled(false);
    consume({ role: 'commentary', content: 'HIDDEN' });
    await controller.deliverMirrorTurns(subscription, consume({ type: 'task_complete', content: 'done' }));
    assert.match(JSON.stringify(adapter.histories), /HIDDEN/);
    assert.equal(adapter.metadata.at(-1)?.metadata.concise, true);
    consume({ type: 'task_started', turnId: 'two' }, { role: 'commentary', content: 'VISIBLE' },
      { type: 'tool_started', toolId: 'c', toolName: 'read' });
    assert.match(JSON.stringify(adapter.histories), /VISIBLE/);
    assert.equal(adapter.tools.at(-1)![0]!.id, 'c');
    assert.notEqual(adapter.metadata.at(-1)!.metadata.concise, true);
  });

  for (const status of ['error', 'interrupted', 'completed'] as const) it(`preserves ${status} without exposing commentary fallback`, async () => {
    const { adapter, controller, subscription, consume } = setup();
    consume({ type: 'task_started' }, { role: 'commentary', content: 'NOT_A_FINAL_ANSWER' },
      { type: 'tool_started', toolId: 'a', toolName: 'read' });
    const turns = consume({ type: status === 'interrupted' ? 'task_aborted' : 'task_complete',
      ...(status === 'error' ? { isError: true, errorText: 'ACTUAL_FAILURE' } : {}) });
    await controller.deliverMirrorTurns(subscription, turns);
    const text = adapter.streamEnds.at(-1)!.text;
    assert.doesNotMatch(text, /NOT_A_FINAL_ANSWER/);
    assert.match(text, status === 'error' ? /ACTUAL_FAILURE/ : status === 'interrupted' ? /已停止/ : /未生成文字答复/);
  });
});

class FakeMirrorFeishuAdapter extends BaseChannelAdapter {
  readonly inputBindings: string[] = [];
  onStreamInput(_chatId: string, messageId: string): void { this.inputBindings.push(messageId); }
  readonly channelType = 'feishu-default';
  readonly provider = 'feishu';
  readonly actions: StructuredStreamingUiActionButton[][][] = [];
  onStreamActions(_chatId: string, actions: StructuredStreamingUiActionButton[][]): void { this.actions.push(actions); }
  readonly texts: string[] = [];
  readonly statuses: string[] = [];
  readonly streamEnds: Array<{ status: 'completed' | 'interrupted' | 'error'; text: string }> = [];
  readonly tools: ToolCallInfo[][] = [];
  readonly tasks: TaskProgressInfo[][] = [];
  readonly histories: StreamingHistoryItem[][] = [];
  readonly notices: RuntimeNoticeInfo[] = [];
  readonly sent: OutboundMessage[] = [];
  readonly metadata: Array<{ chatId: string; streamKey?: string; metadata: StructuredStreamingUiMetadata }> = [];
  streamEndResult = true;
  readonly origins: Array<string | undefined> = [];
  private active = false;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  isRunning(): boolean { return true; }
  consumeOne(): Promise<InboundMessage | null> { return Promise.resolve(null); }
  send(message: OutboundMessage): Promise<SendResult> {
    this.sent.push(message);
    return Promise.resolve({ ok: true });
  }
  validateConfig(): string | null { return null; }
  isAuthorized(): boolean { return true; }

  supportsStructuredStreamingUi(): boolean {
    return true;
  }

  hasActiveStreamingUi(): boolean {
    return this.active;
  }

  getStructuredStreamingUiMessageId(): string | null {
    return this.active ? 'mirror-stream-message-1' : null;
  }

  onMirrorStreamStart(_chatId: string, _streamKey?: string, requestMessageId?: string): void {
    this.origins.push(requestMessageId);
    this.active = true;
  }

  onStreamMetadata(chatId: string, metadata: StructuredStreamingUiMetadata, streamKey?: string): void {
    this.metadata.push({ chatId, streamKey, metadata });
  }

  onStreamText(_chatId: string, text: string): void {
    this.active = true;
    this.texts.push(text);
  }

  onStreamStatus(_chatId: string, statusText: string): void {
    this.active = true;
    this.statuses.push(statusText);
  }

  onToolEvent(_chatId: string, tools: ToolCallInfo[]): void {
    this.tools.push(tools.map((tool) => ({ ...tool })));
  }

  onTaskEvent(_chatId: string, tasks: TaskProgressInfo[]): void {
    this.tasks.push(tasks.map((task) => ({ ...task })));
  }

  onStreamHistory(_chatId: string, items: StreamingHistoryItem[]): void {
    this.histories.push(items.map((item) => (
      item.type === 'tool_panel'
        ? { ...item, tools: item.tools.map((tool) => ({ ...tool })) }
        : { ...item }
    )));
  }

  onRuntimeNotice(_chatId: string, notice: RuntimeNoticeInfo): void {
    this.notices.push({ ...notice });
  }

  onStreamEnd(_chatId: string, status: 'completed' | 'interrupted' | 'error', text: string): Promise<boolean> {
    this.streamEnds.push({ status, text });
    this.active = false;
    return Promise.resolve(this.streamEndResult);
  }
}

class DelayedMirrorCardAdapter extends FakeMirrorFeishuAdapter {
  readonly cardCreateStarted = createDeferred();
  readonly cardCreated = createDeferred();
  private cardMessageId: string | null = null;

  onMirrorStreamStart(): void {}

  getStructuredStreamingUiMessageId(): string | null {
    return this.cardMessageId;
  }

  async waitForStructuredStreamingUiMessageId(): Promise<string | null> {
    this.cardCreateStarted.resolve();
    await this.cardCreated.promise;
    this.cardMessageId = 'delayed-mirror-card-message';
    return this.cardMessageId;
  }
}

describe('mirror-feedback-controller', () => {
  for (const status of ['completed', 'interrupted', 'error'] as const) it(`exposes a scoped stop action during mirror output and settles it on ${status}`, async () => {
    const adapter = new FakeMirrorFeishuAdapter();
    const controller = createMirrorFeedbackController({
      getReplyToMessageId: () => 'om_origin',
      getAdapter: () => adapter, getThreadTitle: () => 'tb-science',
      buildStopCallbackData: sessionId => buildCommandCallbackData('/stop', sessionId),
      nowIso: () => '2026-11-14T00:00:00Z', eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-stop', sessionId: 'session-stop', channelType: 'feishu-default',
      chatId: 'chat-stop', threadId: 'thread-stop', filePath: 'rollout.jsonl', lastDeliveredAt: null,
    });
    consumeMirrorRecords(subscription, [{
      signature: 'output-stop', type: 'message', role: 'assistant', content: '正在执行工具',
      timestamp: '2026-11-14T00:00:00Z', turnId: 'turn-stop',
    }], controller.hooks);
    const action = adapter.actions.at(-1)?.[0]?.[0];
    assert.deepEqual(adapter.origins, ['om_origin']);
    assert.ok(action, 'mirrored output must offer the same stop action as a direct turn');
    assert.equal(action.text, '停止');
    assert.equal(action.disabled, false);
    assert.deepEqual(parseCommandCallbackData(action.callbackData), { commandText: '/stop', scopeSessionId: subscription.sessionId });
    await controller.deliverMirrorTurns(subscription, [{
      streamKey: subscription.pendingTurn!.streamKey, signature: 'end-stop', userText: '', text: '结果',
      startedAt: '2026-11-14T00:00:00Z', timestamp: '2026-11-14T00:00:01Z', status,
    }]);
    if (status === 'completed') assert.deepEqual(adapter.actions.at(-1), []);
    else assert.equal(adapter.actions.at(-1)?.[0]?.[0]?.disabled, true);
  });

  it('resolves the completed lifecycle before rendering one terminal card state', async () => {
    const adapter = new FakeMirrorFeishuAdapter();
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      resolveFinalizedTurnStatus: async (_subscription, turn) => {
        assert.equal(turn.status, 'completed');
        return 'error' as const;
      },
      nowIso: () => '2026-05-14T00:00:00.000Z',
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-error',
      sessionId: 'session-error',
      channelType: 'feishu-default',
      chatId: 'chat-error',
      threadId: 'thread-error',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    const turn = {
      streamKey: 'mirror:session-error:turn-error',
      userText: '触发错误',
      text: '请求失败',
      signature: 'complete-error',
      timestamp: '2026-05-14T00:00:01.000Z',
      startedAt: new Date(Date.now() - 2_000).toISOString(),
      status: 'completed' as const,
      errorText: '{"error":{"type":"invalid_request_error","message":"CODELARK_MOCK_FATAL"}}',
      contextUsage: {
        modelContextWindow: 200_000,
        lastTokenUsage: { inputTokens: 125_300, outputTokens: 4_600 },
      },
    };
    const result = await controller.deliverMirrorTurns(subscription, [turn]);

    assert.equal(result.deliveredCount, 1);
    assert.equal(turn.status, 'error');
    assert.deepEqual(adapter.streamEnds.map((entry) => entry.status), ['error']);
    assert.equal(adapter.streamEnds[0]?.text, '');
    assert.match(adapter.statuses.at(-1) || '', /invalid_request_error · CODELARK_MOCK_FATAL/);
    assert.match(adapter.statuses.at(-1) || '', /已运行 2s/);
    assert.match(adapter.statuses.at(-1) || '', /125k\(63%\) · ↑125k ↓4\.6k/);
    assert.doesNotMatch(adapter.statuses.at(-1) || '', /处理中/);
  });

  it('pushes a recoverable runtime notice into card history without changing completed status', async () => {
    const adapter = new FakeMirrorFeishuAdapter();
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      resolveFinalizedTurnStatus: async (_subscription, turn) => {
        turn.runtimeNotices = [
          {
            level: 'error',
            title: '操作未完成',
            message: 'goal 更新失败\n当前任务仍在继续。',
            source: 'codex_tui',
          },
        ];
        return turn.status;
      },
      nowIso: () => '2026-05-14T00:00:00.000Z',
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-runtime-notice',
      sessionId: 'session-runtime-notice',
      channelType: 'feishu-default',
      chatId: 'chat-runtime-notice',
      threadId: 'thread-runtime-notice',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });
    const turn = {
      streamKey: 'mirror:session-runtime-notice:turn',
      userText: '继续任务',
      text: '任务输出',
      signature: 'runtime-notice-complete',
      timestamp: '2026-05-14T00:00:01.000Z',
      startedAt: '2026-05-14T00:00:00.000Z',
      status: 'completed' as const,
    };

    const result = await controller.deliverMirrorTurns(subscription, [turn]);

    assert.equal(result.deliveredCount, 1);
    assert.equal(turn.status, 'completed');
    assert.deepEqual(adapter.streamEnds.map((entry) => entry.status), ['completed']);
    assert.deepEqual(adapter.notices, [{
      level: 'error',
      title: '操作未完成',
      message: 'goal 更新失败\n当前任务仍在继续。',
      source: 'codex_tui',
    }]);
  });

  it('falls back to an inline quote when the channel has no runtime notice interface', async () => {
    const adapter = new FakeMirrorFeishuAdapter();
    (adapter as { onRuntimeNotice?: unknown }).onRuntimeNotice = undefined;
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      resolveFinalizedTurnStatus: async (_subscription, turn) => {
        turn.runtimeNotices = [{
          level: 'error',
          title: '操作未完成',
          message: 'goal 更新失败\n当前任务仍在继续。',
          source: 'codex_tui',
        }];
        return turn.status;
      },
      nowIso: () => '2026-05-14T00:00:00.000Z',
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-runtime-notice-fallback',
      sessionId: 'session-runtime-notice-fallback',
      channelType: 'feishu-default',
      chatId: 'chat-runtime-notice-fallback',
      threadId: 'thread-runtime-notice-fallback',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    const result = await controller.deliverMirrorTurns(subscription, [{
      streamKey: 'mirror:session-runtime-notice-fallback:turn',
      userText: '继续任务',
      text: '任务输出',
      signature: 'runtime-notice-fallback',
      timestamp: '2026-05-14T00:00:01.000Z',
      startedAt: '2026-05-14T00:00:00.000Z',
      status: 'completed',
    }]);

    assert.equal(result.deliveredCount, 1);
    assert.equal(adapter.streamEnds[0]?.status, 'completed');
    assert.match(adapter.streamEnds[0]?.text || '', /> ⚠️ \*\*操作未完成\*\*/u);
    assert.match(adapter.streamEnds[0]?.text || '', /> goal 更新失败/u);
    assert.match(adapter.streamEnds[0]?.text || '', /> 当前任务仍在继续。/u);
  });

  it('keeps terminal error status single-line and bounded', () => {
    const formatted = formatMirrorTerminalErrorStatus(JSON.stringify({
      error: {
        type: 'invalid_request_error',
        message: `first line\n${'x'.repeat(1_000)}`,
      },
    }));

    assert.match(formatted, /^❌ invalid_request_error · first line /);
    assert.equal(formatted.includes('\n'), false);
    assert.equal(Array.from(formatted).length, 600);
    assert.ok(formatted.endsWith('…'));
  });

  it('explains no_db_connection as an upstream model error instead of a local CodeLark database failure', () => {
    const error = JSON.stringify({
      error: {
        message: 'No connected db.',
        type: 'no_db_connection',
        param: null,
        code: '400',
      },
    });

    assert.equal(
      formatMirrorTerminalErrorStatus(error),
      '❌ 模型服务连接异常 · 400 · no_db_connection',
    );
    const detail = formatMirrorTerminalErrorDetail(error);
    assert.match(detail, /Codex 的模型请求被上游服务拒绝/);
    assert.match(detail, /不是 CodeLark 本地会话数据库断开/);
    assert.match(detail, /400 · no_db_connection/);
    assert.doesNotMatch(detail, /^\{/);
  });

  it('builds mirror stream card title and tags from subscription metadata', () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {
        streamChat() {
          return new ReadableStream({
            start(controller) {
              controller.close();
            },
          });
        },
      },
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    const adapter = new FakeMirrorFeishuAdapter();
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => 'Mirror Thread',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-123456789',
      sessionId: 'session-123456789',
      channelType: 'feishu-default',
      chatId: 'chat-1',
      threadId: 'thread-123456789',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    consumeMirrorRecords(subscription, [
      {
        signature: 'message-1',
        type: 'message',
        role: 'assistant',
        content: '第一段输出',
        timestamp: new Date(baseMs).toISOString(),
        turnId: 'turn-1',
      },
    ], controller.hooks);

    assert.equal(adapter.metadata.length, 1);
    assert.equal(adapter.metadata[0]?.chatId, 'chat-1');
    assert.equal(adapter.metadata[0]?.streamKey, 'mirror:session-123456789:binding-123456789:turn-1');
    assert.equal(adapter.metadata[0]?.metadata.title, 'Mirror Thread');
    assert.deepEqual(adapter.metadata[0]?.metadata.tags, [
      'bridge_id:session-',
      'mirror',
    ]);
  });

  it('preserves word boundaries in successive native assistant snapshots', () => {
    const adapter = new FakeMirrorFeishuAdapter();
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => 'Whitespace regression',
      nowIso: () => '2026-10-27T00:00:00.000Z',
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-whitespace', sessionId: 'session-whitespace',
      channelType: 'feishu-default', chatId: 'chat-whitespace',
      threadId: 'thread-whitespace', filePath: 'rollout.jsonl', lastDeliveredAt: null,
    });
    for (const [index, content] of ['This sample', 'This sample keeps', 'This sample keeps the spaces.'].entries()) {
      consumeMirrorRecords(subscription, [{
        signature: `snapshot-${index}`, type: 'message', role: 'assistant',
        replacementKey: 'same-assistant-item', content,
        timestamp: '2026-10-27T00:00:00.000Z', turnId: 'turn-whitespace',
      }], controller.hooks);
      const rendered = (adapter.histories.at(-1) || []).flatMap(item => item.type === 'markdown' && item.role === 'assistant' ? [item.content] : []).join('');
      assert.equal(rendered, content);
    }
  });

  it('never exposes final-only artifact protocol blocks in mirror card history', () => {
    const adapter = new FakeMirrorFeishuAdapter();
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => '2026-05-14T00:00:00.000Z',
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-artifact-history',
      sessionId: 'session-artifact-history',
      channelType: 'feishu-default',
      chatId: 'chat-artifact-history',
      threadId: 'thread-artifact-history',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    consumeMirrorRecords(subscription, [{
      signature: 'message-artifact-history',
      type: 'message',
      role: 'assistant',
      content: [
        '普通说明中的 `<clk-send>` 只是协议名称，必须完整显示。',
        '<clk-send>{"type":"file","path":"/tmp/visible.txt"}</clk-send>',
        '![本地图片](/tmp/visible.png)',
        '终态不重复。',
      ].join('\n'),
      timestamp: '2026-05-14T00:00:00.000Z',
      turnId: 'turn-artifact-history',
    }], controller.hooks);

    const renderedHistory = adapter.histories.at(-1) || [];
    const renderedText = renderedHistory
      .flatMap((item) => item.type === 'markdown' ? [item.content] : [])
      .join('\n');
    assert.match(renderedText, /普通说明中的 `<clk-send>` 只是协议名称，必须完整显示。/);
    assert.match(renderedText, /终态不重复。/);
    assert.doesNotMatch(renderedText, /visible\.txt/);
    assert.ok(renderedText.includes('[本地图片](/tmp/visible.png)'), 'native image delivery must retain the original link in mirror history');
    assert.match(subscription.pendingTurn?.streamedText || '', /clk-send/);
  });

  it('waits for the real mirror card message before delivering an intermediate artifact', { timeout: 1_000 }, async () => {
    const adapter = new DelayedMirrorCardAdapter();
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => '2026-05-14T00:00:00.000Z',
      eventBatchLimit: 10,
      deliverResponse: async (_adapter, _address, _text, _sessionId, replyToMessageId, attachments) => {
        adapter.sent.push({
          address: { channelType: 'feishu-default', chatId: 'chat-delayed-card' },
          text: '',
          attachments,
          replyToMessageId,
        });
        return { ok: true };
      },
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-delayed-card',
      sessionId: 'session-delayed-card',
      channelType: 'feishu-default',
      chatId: 'chat-delayed-card',
      threadId: 'thread-delayed-card',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    consumeMirrorRecords(subscription, [{
      signature: 'message-delayed-card',
      type: 'message',
      role: 'assistant',
      content: '![延迟图片](/tmp/delayed-card.png)',
      timestamp: '2026-05-14T00:00:01.000Z',
      turnId: 'turn-delayed-card',
    }], controller.hooks);

    await adapter.cardCreateStarted.promise;
    assert.equal(adapter.sent.length, 0);
    adapter.cardCreated.resolve();
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);

    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]?.replyToMessageId, 'delayed-mirror-card-message');
    assert.equal(adapter.sent[0]?.attachments?.[0]?.path, '/tmp/delayed-card.png');
  });

  it('replays stream metadata when a configured adapter is replaced mid-turn', () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {
        streamChat() {
          return new ReadableStream({
            start(controller) {
              controller.close();
            },
          });
        },
      },
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    let adapter = new FakeMirrorFeishuAdapter();
    const firstAdapter = adapter;
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => 'Persistent title',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-restart',
      sessionId: 'session-restart',
      channelType: 'feishu-default',
      chatId: 'chat-restart',
      threadId: 'thread-restart',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    consumeMirrorRecords(subscription, [{
      signature: 'message-before-restart',
      type: 'message',
      role: 'assistant',
      content: 'first chunk',
      timestamp: new Date(baseMs).toISOString(),
      turnId: 'turn-restart',
    }], controller.hooks);
    assert.equal(firstAdapter.metadata.length, 1);
    assert.equal(subscription.pendingTurn?.streamStarted, true);

    adapter = new FakeMirrorFeishuAdapter();
    consumeMirrorRecords(subscription, [{
      signature: 'message-after-restart',
      type: 'message',
      role: 'assistant',
      content: 'second chunk',
      timestamp: new Date(baseMs + 1_000).toISOString(),
      turnId: 'turn-restart',
    }], controller.hooks);

    assert.equal(adapter.metadata.length, 1);
    assert.equal(adapter.metadata[0]?.metadata.title, 'Persistent title');
    assert.deepEqual(adapter.metadata[0]?.metadata.tags, [
      'bridge_id:session-',
      'mirror',
    ]);
  });

  it('keeps last response age visible when mirror tool progress updates the status area', () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {
        streamChat() {
          return new ReadableStream({
            start(controller) {
              controller.close();
            },
          });
        },
      },
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    const adapter = new FakeMirrorFeishuAdapter();
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    let nowMs = baseMs;
    const originalDateNow = Date.now;
    Date.now = () => nowMs;

    try {
      const controller = createMirrorFeedbackController({
        getAdapter: () => adapter,
        getThreadTitle: () => '测试线程',
        getStructuredStreamStatusConfig: () => ({
          idleStartMs: 10_000,
          heartbeatMs: 10_000,
        }),
        nowIso: () => new Date(nowMs).toISOString(),
        eventBatchLimit: 10,
        deliverResponse: async () => ({ ok: true }),
      });
      const subscription = createMirrorSubscription({
        bindingId: 'binding-1',
        sessionId: 'session-1',
        channelType: 'feishu-default',
        chatId: 'chat-1',
        threadId: 'thread-1',
        filePath: 'rollout.jsonl',
        lastDeliveredAt: null,
      });

      consumeMirrorRecords(subscription, [
        {
          signature: 'start-1',
          type: 'task_started',
          content: '',
          timestamp: new Date(baseMs).toISOString(),
          turnId: 'turn-1',
        },
        {
          signature: 'message-1',
          type: 'message',
          role: 'assistant',
          content: '第一段输出',
          timestamp: new Date(baseMs).toISOString(),
          turnId: 'turn-1',
        },
      ], controller.hooks);

      nowMs = baseMs + 15_000;
      consumeMirrorRecords(subscription, [
        {
          signature: 'tool-1',
          type: 'tool_started',
          content: '',
          timestamp: new Date(nowMs).toISOString(),
          turnId: 'turn-1',
          toolId: 'tool-1',
          toolName: 'Bash',
        },
      ], controller.hooks);

      assert.equal(adapter.statuses.at(-1), `${formatFooterClockTime(15_000)} · 已运行 15s · 上次响应 0s`);
    } finally {
      Date.now = originalDateNow;
    }
  });

  it('passes the global tool detail setting into mirror tool rendering', () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {
        streamChat() {
          return new ReadableStream({
            start(controller) {
              controller.close();
            },
          });
        },
      },
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    const adapter = new FakeMirrorFeishuAdapter();
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-1',
      sessionId: 'session-1',
      channelType: 'feishu-default',
      chatId: 'chat-1',
      threadId: 'thread-1',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    consumeMirrorRecords(subscription, [
      {
        signature: 'tool-start-1',
        type: 'tool_started',
        content: '',
        timestamp: new Date(baseMs).toISOString(),
        turnId: 'turn-1',
        toolId: 'tool-1',
        toolName: 'Bash',
        toolInput: { command: 'pwd' },
      },
      {
        signature: 'tool-end-1',
        type: 'tool_finished',
        content: '/tmp/project',
        timestamp: new Date(baseMs + 1000).toISOString(),
        turnId: 'turn-1',
        toolId: 'tool-1',
      },
    ], controller.hooks);

    assert.equal(adapter.tools.at(-1)?.[0]?.input, 'pwd');
    assert.equal(adapter.tools.at(-1)?.[0]?.output, '/tmp/project');

  });

  it('shows mirror context and turn token usage in the stream status area and final card', async () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {
        streamChat() {
          return new ReadableStream({
            start(controller) {
              controller.close();
            },
          });
        },
      },
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    const adapter = new FakeMirrorFeishuAdapter();
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-1',
      sessionId: 'session-1',
      channelType: 'feishu-default',
      chatId: 'chat-1',
      threadId: 'thread-1',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    const finalized = consumeMirrorRecords(subscription, [
      {
        signature: 'start-1',
        type: 'task_started',
        content: '',
        timestamp: new Date(baseMs).toISOString(),
        turnId: 'turn-1',
      },
      {
        signature: 'usage-1',
        type: 'context_usage',
        content: '',
        timestamp: new Date(baseMs + 1000).toISOString(),
        turnId: 'turn-1',
        contextUsage: {
          modelContextWindow: 200_000,
          lastTokenUsage: {
            inputTokens: 125_300,
            outputTokens: 4_600,
          },
        },
      },
      {
        signature: 'complete-1',
        type: 'task_complete',
        content: '最终回答',
        timestamp: new Date(baseMs + 2000).toISOString(),
        turnId: 'turn-1',
      },
    ], controller.hooks);

    assert.match(adapter.statuses.at(-1) || '', /125k\(63%\)/);
    assert.match(adapter.statuses.at(-1) || '', /↑125k ↓4\.6k/);
    await controller.deliverMirrorTurns(subscription, finalized);
    assert.equal(adapter.streamEnds[0]?.status, 'completed');
    assert.equal(adapter.streamEnds[0]?.text, '');
  });

  it('delivers clk ask question cards after mirror stream finalization', async () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {
        streamChat() {
          return new ReadableStream({
            start(controller) {
              controller.close();
            },
          });
        },
      },
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    const adapter = new FakeMirrorFeishuAdapter();
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-1',
      sessionId: 'session-1',
      channelType: 'feishu-default',
      chatId: 'chat-1',
      threadId: 'thread-1',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    const finalized = consumeMirrorRecords(subscription, [
      {
        signature: 'message-ask',
        type: 'message',
        role: 'assistant',
        content: '需要确认。',
        timestamp: new Date(baseMs).toISOString(),
        turnId: 'turn-1',
      },
      {
        signature: 'complete-ask',
        type: 'task_complete',
        content: [
          '需要确认。',
          '<clk-ask>{"question":"请选择环境","options":["测试","生产"],"input":{"label":"补充说明","placeholder":"可留空"},"submitText":"提交"}</clk-ask>',
        ].join('\n'),
        timestamp: new Date(baseMs).toISOString(),
        turnId: 'turn-1',
      },
    ], controller.hooks);

    await controller.deliverMirrorTurns(subscription, finalized);

    assert.equal(adapter.streamEnds[0]?.status, 'completed');
    assert.equal(adapter.streamEnds[0]?.text, '');
    assert.doesNotMatch(adapter.streamEnds[0]?.text || '', /clk-ask/);
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0]?.text, '请选择环境');
    assert.equal(adapter.sent[0]?.replyToMessageId, 'mirror-stream-message-1');
    assert.equal(adapter.sent[0]?.richCard?.title, '需要确认');
    assert.equal(adapter.sent[0]?.richCard?.form?.optionElementId, 'clk_choice');
    assert.equal(adapter.sent[0]?.richCard?.form?.inputLabel, '补充说明');
  });

  it('delivers clk-send and clk-input side effects after mirror stream finalization', async () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {} as never,
      permissions: { resolvePendingPermission: () => false },
      lifecycle: {},
    });
    const adapter = new FakeMirrorFeishuAdapter();
    const manualInputs: Array<{ sourceBindingId: string; target: OutboundManualInput['target']; text: string }> = [];
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
      deliverManualInput: async (sourceBindingId, input) => {
        manualInputs.push({ sourceBindingId, target: input.target, text: input.text });
      },
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-source',
      sessionId: 'session-1',
      channelType: 'feishu-default',
      chatId: 'chat-1',
      threadId: 'thread-1',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });
    const finalized = consumeMirrorRecords(subscription, [{
      signature: 'complete-side-effects',
      type: 'task_complete',
      content: [
        '<clk-send>{"msg_type":"text","content":{"text":"mirror hello"}}</clk-send>',
        '<clk-input>{"target":"target-chat","text":"/stop"}</clk-input>',
      ].join('\n'),
      timestamp: new Date(baseMs).toISOString(),
      turnId: 'turn-1',
    }], controller.hooks);

    await controller.deliverMirrorTurns(subscription, finalized);

    assert.equal(adapter.streamEnds[0]?.status, 'completed');
    assert.doesNotMatch(adapter.streamEnds[0]?.text || '', /clk-send|clk-input/u);
    assert.deepEqual(adapter.sent.map((message) => message.platformMessage).filter(Boolean), [{
      msgType: 'text',
      content: { text: 'mirror hello' },
    }]);
    assert.deepEqual(manualInputs, [{ sourceBindingId: 'binding-source', target: 'target-chat', text: '/stop' }]);
  });

  it('does not replay earlier mirror side effects when a later action fails', async () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {} as never,
      permissions: { resolvePendingPermission: () => false },
      lifecycle: {},
    });
    const adapter = new FakeMirrorFeishuAdapter();
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
      deliverManualInput: async () => { throw new Error('target bridge offline'); },
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-source',
      sessionId: 'session-1',
      channelType: 'feishu-default',
      chatId: 'chat-1',
      threadId: 'thread-1',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });
    const finalized = consumeMirrorRecords(subscription, [{
      signature: 'complete-partial-failure',
      type: 'task_complete',
      content: [
        '<clk-send>{"msg_type":"text","content":{"text":"send once"}}</clk-send>',
        '<clk-input>{"target":"offline-target","text":"hello"}</clk-input>',
      ].join('\n'),
      timestamp: new Date(baseMs).toISOString(),
      turnId: 'turn-1',
    }], controller.hooks);

    await controller.deliverMirrorTurns(subscription, finalized);

    assert.equal(adapter.sent.filter((message) => message.platformMessage).length, 1);
    assert.equal(subscription.lastDeliveredAt, new Date(baseMs).toISOString());
  });

  it('preserves clk ask question cards when mirror falls back to message delivery', async () => {
    initBridgeContext({
      store: new JsonFileStore(new Map()),
      llm: {
        streamChat() {
          return new ReadableStream({
            start(controller) {
              controller.close();
            },
          });
        },
      },
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    const adapter = new FakeMirrorFeishuAdapter();
    adapter.streamEndResult = false;
    const baseMs = Date.parse('2026-05-14T00:00:00.000Z');
    const controller = createMirrorFeedbackController({
      getAdapter: () => adapter,
      getThreadTitle: () => '测试线程',
      nowIso: () => new Date(baseMs).toISOString(),
      eventBatchLimit: 10,
      deliverResponse: async () => ({ ok: true }),
    });
    const subscription = createMirrorSubscription({
      bindingId: 'binding-1',
      sessionId: 'session-1',
      channelType: 'feishu-default',
      chatId: 'chat-1',
      threadId: 'thread-1',
      filePath: 'rollout.jsonl',
      lastDeliveredAt: null,
    });

    const finalized = consumeMirrorRecords(subscription, [
      {
        signature: 'complete-ask-fallback',
        type: 'task_complete',
        content: [
          '需要确认。',
          '<clk-ask>{"question":"请选择策略","options":["灰度","全量"]}</clk-ask>',
        ].join('\n'),
        timestamp: new Date(baseMs).toISOString(),
        turnId: 'turn-1',
      },
    ], controller.hooks);

    await controller.deliverMirrorTurns(subscription, finalized);

    assert.equal(adapter.streamEnds[0]?.status, 'completed');
    assert.equal(adapter.sent.length, 2);
    assert.match(adapter.sent[0]?.text || '', /需要确认。/);
    assert.doesNotMatch(adapter.sent[0]?.text || '', /clk-ask/);
    assert.equal(adapter.sent[1]?.text, '请选择策略');
    assert.equal(adapter.sent[1]?.richCard?.actions?.[0]?.length, 2);
  });
});
