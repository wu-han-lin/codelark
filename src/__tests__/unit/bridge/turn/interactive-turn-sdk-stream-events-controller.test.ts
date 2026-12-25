import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  createInteractiveSdkStreamEventsController,
} from '../../../../bridge/turn/interactive/sdk-stream-events-controller.js';
import type {
  InteractiveStreamFeedback,
  InteractiveStreamUiController,
} from '../../../../bridge/turn/interactive/stream-ui-controller.js';
import { createStreamState } from '../../../../bridge/turn/stream-state.js';
import { initBridgeTestContext } from '../../../helpers/bridge/test-bridge-utils.js';

function makeHarness(options: {
  current?: boolean;
  hasStreamingCards?: boolean;
} = {}) {
  initBridgeTestContext();
  let now = 1000;
  const streamTexts: string[] = [];
  const toolEvents: unknown[] = [];
  const historySnapshots: unknown[] = [];
  const previewTexts: string[] = [];
  const healthProgress: Array<{ type: string; detail?: string; activityAtMs?: number }> = [];
  const healthTools: Array<{ toolId: string; toolName: string; status: string }> = [];
  let touchCount = 0;
  let statusPushCount = 0;
  let snapshotSyncCount = 0;

  const streamFeedback = {
    target: {
      adapter: {} as never,
      channelType: 'feishu',
      chatId: 'chat-1',
      streamKey: 'stream-1',
    },
    pushText(text: string) {
      streamTexts.push(text);
    },
    pushHistory(items) {
      historySnapshots.push(structuredClone(items));
    },
    pushTools(tools: unknown[]) {
      toolEvents.push(tools);
    },
    pushTasks() {},
    pushStatus() { return true; },
    pushMetadata() { return true; },
    pushActions() { return true; },
    async finalize() { return true; },
  } satisfies InteractiveStreamFeedback;
  const streamUi = {
    target: streamFeedback.target,
    feedback: streamFeedback,
    hasStreamingCards: options.hasStreamingCards ?? true,
    supportsStructuredStreamUi: true,
    pushMetadata() {},
    pushRunningStatus() {
      statusPushCount += 1;
    },
    syncSnapshot() {
      snapshotSyncCount += 1;
    },
    startStatusHeartbeat() {},
    stopStatusUpdates() {},
    recordInactiveOnce() {},
    async finalizeOnce() {
      return true;
    },
    async settleScheduleWaitWave() {
      return true;
    },
    resumeAfterScheduleWait() {},
    isScheduleWaitSettled() {
      return false;
    },
    shouldSkipTextDelivery() {
      return false;
    },
  } satisfies InteractiveStreamUiController;
  const taskState = {
    lastActivityAt: 0,
    lastResponseAt: null,
    lastContentResponseAt: null,
  };
  const streamState = createStreamState(now);
  const controller = createInteractiveSdkStreamEventsController({
    sessionId: 'session-1',
    taskId: 'task-1',
    streamState,
    taskState,
    streamUi,
    streamFeedback,
    nowMs: () => {
      now += 10;
      return now;
    },
    isCurrentTask: () => options.current ?? true,
    touchTask() {
      touchCount += 1;
    },
    recordHealthProgress(_sessionId, type, detail, activityAtMs) {
      healthProgress.push({ type, detail, ...(activityAtMs !== undefined ? { activityAtMs } : {}) });
    },
    recordHealthTool(_sessionId, toolId, toolName, status) {
      healthTools.push({ toolId, toolName, status });
    },
    previewOnPartialText(text) {
      previewTexts.push(text);
    },
  });

  return {
    controller,
    streamState,
    taskState,
    streamTexts,
    toolEvents,
    historySnapshots,
    previewTexts,
    healthProgress,
    healthTools,
    get touchCount() { return touchCount; },
    get statusPushCount() { return statusPushCount; },
    get snapshotSyncCount() { return snapshotSyncCount; },
  };
}

describe('interactive-turn sdk-stream-events-controller', () => {
  it('uses the native activity timestamp instead of making delayed observations look fresh', () => {
    const harness = makeHarness();
    harness.controller.onStatusNote('最近工具活动：Write 开始执行', 1005);
    assert.equal(harness.taskState.lastActivityAt, 1005);
    assert.equal(harness.healthProgress.at(-1)?.activityAtMs, 1005);
    harness.controller.onStatusNote('最近工具活动：Write 开始执行', 1005);
    assert.equal(harness.taskState.lastActivityAt, 1005);
    assert.equal(harness.streamTexts.length, 0);
    assert.equal(harness.toolEvents.length, 0);
  });
  it('routes partial text through preview, health, task activity, and streaming card text', () => {
    const harness = makeHarness();

    harness.controller.onPartialText([
      '正文',
      '<clk-send>{"type":"file","path":"D:\\\\a.txt"}</clk-send>',
    ].join('\n'));

    assert.deepEqual(harness.previewTexts, [
      '正文\n<clk-send>{"type":"file","path":"D:\\\\a.txt"}</clk-send>',
    ]);
    assert.deepEqual(harness.streamTexts, ['正文']);
    assert.deepEqual(harness.healthProgress, [{ type: 'text', detail: undefined }]);
    assert.equal(harness.taskState.lastResponseAt, 1010);
    assert.equal(harness.taskState.lastContentResponseAt, 1010);
    assert.equal(harness.touchCount, 1);
    assert.equal(harness.statusPushCount, 1);
    assert.equal(harness.snapshotSyncCount, 1);
  });

  it('records permission waits as activity and runtime status updates', () => {
    const harness = makeHarness();

    harness.controller.onPermissionWait('apply_patch');

    assert.deepEqual(harness.healthProgress, [{
      type: 'permission_wait',
      detail: '当前正在等待工具 apply_patch 的权限确认。',
    }]);
    assert.equal(harness.touchCount, 1);
    assert.equal(harness.statusPushCount, 1);
    assert.equal(harness.snapshotSyncCount, 1);
  });

  it('classifies automatic SDK inputs and keeps IDs on live human follow-ups', () => {
    const harness = makeHarness();
    harness.controller.onHistoryItem({ type: 'markdown', role: 'user',
      content: '<codelark_source>\nmonitor\n</codelark_source>\n\nautomatic' });
    harness.controller.onHistoryItem({ type: 'markdown', role: 'user',
      content: 'human\n<codelark_input message_id="om_live" />' });
    assert.deepEqual(harness.historySnapshots.at(-1), [
      { type: 'markdown', role: 'system', content: '<codelark_source>\nmonitor\n</codelark_source>\n\nautomatic' },
      { type: 'markdown', role: 'user', content: 'human', inputMessageId: 'om_live' },
    ]);
  });

  it('keeps a provider reasoning heading while a later snapshot replaces only the answer', () => {
    const harness = makeHarness();

    harness.controller.onPartialText('最终问候\n\n**简短思考标题**');
    harness.controller.onHistoryItem({
      type: 'markdown',
      role: 'thinking',
      content: '**简短思考标题**',
    });
    harness.controller.onPartialText('最终问候');

    assert.deepEqual(harness.historySnapshots.at(-1), [
      { type: 'markdown', role: 'thinking', content: '**简短思考标题**' },
      { type: 'markdown', role: 'assistant', content: '最终问候', streaming: true },
    ]);
  });

  it('preserves an explicit history collapse title for the Feishu renderer', () => {
    const harness = makeHarness();

    harness.controller.onHistoryItem({
      type: 'markdown',
      role: 'thinking',
      content: '> 完整长思考',
      collapseTitle: '💭 Cursor 思考 · 展开查看',
    });

    assert.deepEqual(harness.historySnapshots.at(-1), [{
      type: 'markdown',
      role: 'thinking',
      content: '> 完整长思考',
      collapseTitle: '💭 Cursor 思考 · 展开查看',
    }]);
  });

  it('ignores stale task events before mutating stream state or UI', () => {
    const harness = makeHarness({ current: false });

    harness.controller.onPartialText('正文');
    harness.controller.onToolEvent('tool-1', 'shell', 'running');
    harness.controller.onTaskEvent([{ text: 'step', status: 'in_progress' }]);
    harness.controller.onStatusNote('waiting');
    harness.controller.onContextUsage({
      modelContextWindow: 200_000,
      lastTokenUsage: { inputTokens: 125_000, outputTokens: 4_000 },
    });

    assert.deepEqual(harness.previewTexts, []);
    assert.deepEqual(harness.streamTexts, []);
    assert.deepEqual(harness.toolEvents, []);
    assert.deepEqual(harness.healthProgress, []);
    assert.deepEqual(harness.healthTools, []);
    assert.equal(harness.touchCount, 0);
    assert.equal(harness.statusPushCount, 0);
    assert.equal(harness.snapshotSyncCount, 0);
  });

  it('updates context usage as stream activity and pushes runtime status', () => {
    const harness = makeHarness();

    harness.controller.onContextUsage({
      modelContextWindow: 200_000,
      lastTokenUsage: {
        inputTokens: 125_300,
        outputTokens: 4_600,
      },
    });

    assert.equal(harness.taskState.lastActivityAt, 1010);
    assert.equal(harness.touchCount, 1);
    assert.equal(harness.statusPushCount, 1);
    assert.equal(harness.snapshotSyncCount, 1);
  });

  it('uses the shared tool event reducer and always keeps tool details', () => {
    const harness = makeHarness();
    harness.controller.onToolEvent('tool-1', 'Bash', 'running', { input: { command: 'pwd' } });
    harness.controller.onToolEvent('tool-1', '', 'complete', { output: '/tmp/project' });

    assert.deepEqual(harness.toolEvents.at(-1), [{
      id: 'tool-1',
      name: 'Bash',
      status: 'complete',
      input: 'pwd',
      output: '/tmp/project',
      detail: {
        kind: 'exec_command',
        command: 'pwd',
        output: '/tmp/project',
        rawOutput: '/tmp/project',
      },
    }]);
  });

  it('clears stale thinking note on text or normal tool activity and tracks schedule wait status', () => {
    const harness = makeHarness();
    harness.controller.onStatusNote('Antigravity (agy) 正在思考…', 1005);
    assert.equal(harness.streamState.statusNote, 'Antigravity (agy) 正在思考…');

    // Text output clears stale thinking status when no schedule timer is running.
    harness.controller.onPartialText('这是第一段正文回复');
    assert.equal(harness.streamState.statusNote, null);

    // Starting a schedule tool switches statusNote to waiting for timer.
    harness.controller.onToolEvent('sched-1', 'Run schedule', 'running', { input: { DurationSeconds: 4200 } });
    assert.equal(harness.streamState.statusNote, '等待后台定时任务触发…');

    // A later thought + text while schedule is still running restores schedule wait instead of leaving "正在思考…".
    harness.controller.onStatusNote('Antigravity (agy) 正在思考…', 1015);
    assert.equal(harness.streamState.statusNote, 'Antigravity (agy) 正在思考…');
    harness.controller.onPartialText('这是第一段正文回复\n已挂设 70 分钟后自动复查。');
    assert.equal(harness.streamState.statusNote, '等待后台定时任务触发…');

    // Completing the schedule tool clears the schedule wait status.
    harness.controller.onToolEvent('sched-1', 'Run schedule', 'complete', { output: 'Timer fired' });
    assert.equal(harness.streamState.statusNote, null);

    // A normal tool also clears stale thinking status.
    harness.controller.onStatusNote('Antigravity (agy) 正在思考…', 1020);
    harness.controller.onToolEvent('cmd-1', 'Bash', 'running', { input: { command: 'ls' } });
    assert.equal(harness.streamState.statusNote, null);
  });
});
