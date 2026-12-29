import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStreamState } from '../../../../bridge/turn/stream-state.js';
import { createInteractiveStreamUiController } from '../../../../bridge/turn/interactive/stream-ui-controller.js';
import {
  createInteractiveSdkStreamEventsController,
  type ScheduleWaitWakeSource,
} from '../../../../bridge/turn/interactive/sdk-stream-events-controller.js';
import {
  runInteractiveMessage,
  type InteractiveTaskState,
  type InteractiveTurnSettledContext,
} from '../../../../bridge/turn/interactive/runner.js';
import { RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';

describe('schedule-wait wave settlement and resume', () => {
  it('settles card to completed during schedule wait, skips empty wake on timer finish, and opens a new card on real wake activity', async () => {
    const finalized: Array<{ status: string; text: string; streamKey?: string }> = [];
    const actionsPushed: unknown[] = [];
    class CardAdapter extends RecordingAdapter {
      override onStreamText() {}
      override onStreamHistory() {}
      override onStreamStatus() {}
      override onStreamMetadata() {}
      override onStreamActions(_chatId: string, rows: any) { actionsPushed.push(rows); }
      override async onStreamEnd(_chatId: string, status: 'completed' | 'interrupted' | 'error', text: string, streamKey?: string) {
        finalized.push({ status, text, streamKey });
        return true;
      }
    }

    const adapter = new CardAdapter();
    const streamState = createStreamState(1_000);
    const taskState: any = {
      id: 't1',
      streamKey: 'sk-1',
      sessionId: 'sess-1',
      hasStreamingCards: true,
      structuredStreamUiActive: false,
      lastActivityAt: 1_000,
      streamFinalized: false,
      uiEnded: false,
    };
    const streamUi = createInteractiveStreamUiController({
      adapter,
      channelType: 'feishu',
      chatId: 'oc_sched',
      streamKey: 'sk-1',
      sessionId: 'sess-1',
      streamState,
      taskState,
      statusTiming: { idleStartMs: 1_000, heartbeatMs: 60_000 },
      stopCallbackData: 'clk-command:sess-1:%2Fstop',
      nowMs: () => 2_000,
      setIntervalFn: () => 1 as any,
      clearIntervalFn: () => {},
      ensureStarted: () => {},
      isCurrentTask: () => true,
      isAborted: () => false,
      endPreview: () => {},
      normalizeFinalText: (t) => t,
    });
    streamUi.startStatusHeartbeat();

    const settledTexts: string[] = [];
    let resumeCount = 0;
    const events = createInteractiveSdkStreamEventsController({
      sessionId: 'sess-1',
      taskId: 't1',
      streamState,
      taskState,
      streamUi,
      streamFeedback: streamUi.feedback,
      nowMs: () => 2_000,
      isCurrentTask: () => true,
      touchTask: () => {},
      recordHealthProgress: () => {},
      recordHealthTool: () => {},
      scheduleWaitSettleAfterTextMs: 30,
      onScheduleWaitSettled: (text) => {
        settledTexts.push(text);
        void streamUi.settleScheduleWaitWave(text);
      },
      onResumeFromScheduleWait: () => {
        resumeCount += 1;
        streamUi.resumeAfterScheduleWait(`sk-1:wave:${resumeCount}`);
      },
    });

    try {
      // 1. Model schedules a background timer and outputs wrap-up text.
      events.onToolEvent('sched-1', 'Run schedule', 'running', { input: { DurationSeconds: 4200 } });
      events.onPartialText('任务健康运行中，已挂设 70 分钟后复查。');
      assert.equal(settledTexts.length, 0);

      // 2. After quiet window, wave settles to completed (DONE card).
      await delay(70);
      assert.deepEqual(settledTexts, ['任务健康运行中，已挂设 70 分钟后复查。']);
      assert.equal(streamUi.isScheduleWaitSettled(), true);
      assert.equal(finalized.length, 1);
      assert.equal(finalized[0]!.status, 'completed');
      assert.equal(finalized[0]!.streamKey, 'sk-1');

      // 3. Timer completion event alone does not wake up an empty card.
      events.onToolEvent('sched-1', 'Run schedule', 'complete', { output: 'Timer fired' });
      assert.equal(resumeCount, 0);
      assert.equal(streamUi.isScheduleWaitSettled(), true);

      // 4. Real model activity after wake-up resumes into a new wave with a fresh streamKey.
      events.onToolEvent('cmd-2', 'Bash', 'running', { input: { command: 'ps aux' } });
      assert.equal(resumeCount, 1);
      assert.equal(streamUi.isScheduleWaitSettled(), false);
      assert.equal(streamUi.target.streamKey, 'sk-1:wave:1');

      // 5. Finalizing the second wave seals the second card cleanly.
      events.onPartialText('任务健康运行中，已挂设 70 分钟后复查。\n全部任务已完成！');
      const ok = await streamUi.finalizeOnce('completed', '全部任务已完成！');
      assert.equal(ok, true);
      assert.equal(finalized.length, 2);
      assert.equal(finalized[1]!.status, 'completed');
      assert.equal(finalized[1]!.streamKey, 'sk-1:wave:1');
    } finally {
      events.dispose();
      streamUi.stopStatusUpdates();
    }
  });

  it('never settles a card as empty DONE while the model is thinking after tool calls with an older schedule still active', async () => {
    const finalized: string[] = [];
    class CardAdapter extends RecordingAdapter {
      override onStreamText() {}
      override onStreamHistory() {}
      override onStreamStatus() {}
      override onStreamMetadata() {}
      override onStreamActions() {}
      override async onStreamEnd(_chatId: string, status: string, text: string) {
        finalized.push(`${status}:${text}`);
        return true;
      }
    }
    const streamState = createStreamState(1_000);
    const taskState: any = { id: 't3', streamKey: 'sk-3', sessionId: 'sess-3', hasStreamingCards: true, structuredStreamUiActive: false, lastActivityAt: 1_000, streamFinalized: false, uiEnded: false };
    const streamUi = createInteractiveStreamUiController({
      adapter: new CardAdapter(),
      channelType: 'feishu',
      chatId: 'oc_sched_3',
      streamKey: 'sk-3',
      sessionId: 'sess-3',
      streamState,
      taskState,
      statusTiming: { idleStartMs: 1_000, heartbeatMs: 60_000 },
      nowMs: () => 2_000,
      setIntervalFn: () => 1 as any,
      clearIntervalFn: () => {},
      ensureStarted: () => {},
      isCurrentTask: () => true,
      isAborted: () => false,
      endPreview: () => {},
      normalizeFinalText: (t) => t,
    });
    let settledCount = 0;
    const events = createInteractiveSdkStreamEventsController({
      sessionId: 'sess-3',
      taskId: 't3',
      streamState,
      taskState,
      streamUi,
      streamFeedback: streamUi.feedback,
      nowMs: () => 2_000,
      isCurrentTask: () => true,
      touchTask: () => {},
      recordHealthProgress: () => {},
      recordHealthTool: () => {},
      scheduleWaitSettleAfterTextMs: 30,
      onScheduleWaitSettled: (text) => {
        settledCount += 1;
        void streamUi.settleScheduleWaitWave(text);
      },
      onResumeFromScheduleWait: () => {
        streamUi.resumeAfterScheduleWait();
      },
    });
    try {
      // Wave 1 sets a background schedule and settles after outputting text.
      events.onToolEvent('sched-old', 'Run schedule', 'running');
      events.onPartialText('第一波汇报完毕。');
      await delay(60);
      assert.equal(settledCount, 1);

      // User steers with a new question while sched-old is still active; model runs a tool and then thinks silently.
      events.notifyExternalResume();
      streamUi.resumeAfterScheduleWait();
      events.onToolEvent('read-1', 'Read', 'running');
      events.onToolEvent('read-1', 'Read', 'complete', { output: 'file content' });
      // Wait well past the settle delay while model is still thinking before writing any answer.
      await delay(90);
      assert.equal(settledCount, 1, 'must NOT settle as empty DONE before trailing assistant text arrives');
      assert.equal(streamUi.isScheduleWaitSettled(), false);

      // Once the model writes its real answer and goes quiet, it settles cleanly.
      events.onPartialText('第一波汇报完毕。\n\nEmbedding 权限来自本机 ArkCLI 配置。');
      await delay(60);
      assert.equal(settledCount, 2);
      assert.equal(streamUi.isScheduleWaitSettled(), true);
      assert.equal(finalized.length, 2);
    } finally {
      events.dispose();
      streamUi.stopStatusUpdates();
    }
  });

  it('does not overwrite an already-settled schedule card if finalizeOnce runs while still sleeping', async () => {
    let endCount = 0;
    class CardAdapter extends RecordingAdapter {
      override onStreamText() {}
      override onStreamHistory() {}
      override onStreamStatus() {}
      override onStreamMetadata() {}
      override onStreamActions() {}
      override async onStreamEnd() { endCount += 1; return true; }
    }
    const streamState = createStreamState(1_000);
    const taskState: any = { id: 't2', streamKey: 'sk-2', sessionId: 'sess-2', hasStreamingCards: true, structuredStreamUiActive: false, lastActivityAt: 1_000, streamFinalized: false, uiEnded: false };
    const streamUi = createInteractiveStreamUiController({
      adapter: new CardAdapter(),
      channelType: 'feishu',
      chatId: 'oc_sched_2',
      streamKey: 'sk-2',
      sessionId: 'sess-2',
      streamState,
      taskState,
      statusTiming: { idleStartMs: 1_000, heartbeatMs: 60_000 },
      nowMs: () => 2_000,
      setIntervalFn: () => 1 as any,
      clearIntervalFn: () => {},
      ensureStarted: () => {},
      isCurrentTask: () => true,
      isAborted: () => false,
      endPreview: () => {},
      normalizeFinalText: (t) => t,
    });
    assert.equal(await streamUi.settleScheduleWaitWave('已挂设定时器'), true);
    assert.equal(endCount, 1);
    assert.equal(await streamUi.finalizeOnce('interrupted', '用户取消'), true);
    assert.equal(endCount, 1, 'already-settled schedule card must not be overwritten as interrupted');
  });

  it('settles ACP turns with background Shell tasks (with or without schedule) and guards against preamble-then-thinking', async () => {
    const finalized: Array<{ status: string; text: string }> = [];
    class CardAdapter extends RecordingAdapter {
      override onStreamText() {}
      override onStreamHistory() {}
      override onStreamStatus() {}
      override onStreamMetadata() {}
      override onStreamActions() {}
      override async onStreamEnd(_chatId: string, status: 'completed' | 'interrupted' | 'error', text: string) {
        finalized.push({ status, text });
        return true;
      }
    }

    const streamState = createStreamState(1_000);
    const taskState: any = {
      id: 't-bg',
      streamKey: 'sk-bg',
      sessionId: 'sess-bg',
      hasStreamingCards: true,
      structuredStreamUiActive: false,
      lastActivityAt: 1_000,
      streamFinalized: false,
      uiEnded: false,
    };
    const streamUi = createInteractiveStreamUiController({
      adapter: new CardAdapter(),
      channelType: 'feishu',
      chatId: 'oc_bg',
      streamKey: 'sk-bg',
      sessionId: 'sess-bg',
      streamState,
      taskState,
      statusTiming: { idleStartMs: 1_000, heartbeatMs: 60_000 },
      nowMs: () => 2_000,
      setIntervalFn: () => 1 as any,
      clearIntervalFn: () => {},
      ensureStarted: () => {},
      isCurrentTask: () => true,
      isAborted: () => false,
      endPreview: () => {},
      normalizeFinalText: (t) => t,
    });

    const settledTexts: string[] = [];
    const wakeSources: ScheduleWaitWakeSource[] = [];
    const events = createInteractiveSdkStreamEventsController({
      sessionId: 'sess-bg',
      taskId: 't-bg',
      streamState,
      taskState,
      streamUi,
      streamFeedback: streamUi.feedback,
      nowMs: () => 2_000,
      isCurrentTask: () => true,
      touchTask: () => {},
      recordHealthProgress: () => {},
      recordHealthTool: () => {},
      allowBackgroundToolWaitSettle: true,
      scheduleWaitSettleAfterTextMs: 30,
      onScheduleWaitSettled: (text) => {
        settledTexts.push(text);
        void streamUi.settleScheduleWaitWave(text);
      },
      onResumeFromScheduleWait: (source) => {
        wakeSources.push(source);
        streamUi.resumeAfterScheduleWait();
      },
    });

    try {
      // 1. Background run_command (Shell) stays running (no schedule at all).
      events.onToolEvent('bg-shell-1', 'Shell', 'running', { input: { command: 'python3 run.py' } });
      // Preamble followed by thinking must NOT settle.
      events.onPartialText('我先启动后台任务并检查状态。');
      events.onStatusNote('Antigravity (agy) 正在思考…');
      await delay(70);
      assert.equal(settledTexts.length, 0, 're-entering thinking after preamble must prevent premature settlement');

      // 2. Model writes final wrap-up reply while bg-shell-1 remains running -> settles cleanly!
      events.onPartialText('我先启动后台任务并检查状态。\n\n后台产线已启动，等它跑完再通知你。');
      await delay(70);
      assert.equal(settledTexts.length, 1);
      assert.equal(streamUi.isScheduleWaitSettled(), true);
      assert.equal(finalized.length, 1);

      // 3. Background shell completion alone does not open an empty card; real model activity resumes with wakeSource='task'.
      events.onToolEvent('bg-shell-1', 'Shell', 'complete', { output: 'exit 0' });
      assert.equal(wakeSources.length, 0);
      assert.equal(streamUi.isScheduleWaitSettled(), true);

      events.onToolEvent('bg-shell-2', 'Shell', 'running', { input: { command: 'python3 run_next.py' } });
      assert.deepEqual(wakeSources, ['task']);
      assert.equal(streamUi.isScheduleWaitSettled(), false);

      // 4. Second wave wraps up with both background Shell + Run schedule still running -> slices only wave-2 text and settles!
      events.onToolEvent('sched-2', 'Run schedule', 'running', { input: { DurationSeconds: 1800 } });
      events.onPartialText('我先启动后台任务并检查状态。\n\n后台产线已启动，等它跑完再通知你。\n\n第二波巡检完成。');
      await delay(70);
      assert.equal(settledTexts.length, 2);
      assert.equal(settledTexts[1], '第二波巡检完成。');
      assert.equal(finalized.length, 2);
    } finally {
      events.dispose();
      streamUi.stopStatusUpdates();
    }
  });

  it('requires usage_update before agy wave settlement and tracks human vs automated waves across wake-ups and steer', async () => {
    const settledNotices: Array<{ streamKey: string; context: InteractiveTurnSettledContext }> = [];
    const finalizedCards: Array<{ status: string; text: string; streamKey?: string }> = [];
    const startedStreams: Array<{ streamKey?: string; requestMessageId?: string }> = [];
    const pushedTexts: Array<{ text: string; streamKey?: string }> = [];

    class MockFeishuCardAdapter extends RecordingAdapter {
      override readonly provider = 'feishu';
      override onMessageStart(_chatId: string, streamKey?: string, requestMessageId?: string) {
        startedStreams.push({ streamKey, requestMessageId });
      }
      override onStreamText(_chatId: string, fullText: string, streamKey?: string) {
        pushedTexts.push({ text: fullText, streamKey });
      }
      override onStreamHistory() {}
      override onStreamStatus() {}
      override onStreamMetadata() {}
      override onStreamActions() {}
      override supportsStructuredStreamingUi() { return true; }
      override async onStreamEnd(_chatId: string, status: 'completed' | 'interrupted' | 'error', text: string, streamKey?: string) {
        finalizedCards.push({ status, text, streamKey });
        return true;
      }
    }

    const adapter = new MockFeishuCardAdapter();
    let activeTask: InteractiveTaskState | undefined;
    let releaseTurn!: () => void;
    let emitText: ((fullText: string) => void) | undefined;
    let emitTool: ((id: string, name: string, status: 'running' | 'complete' | 'error') => void) | undefined;
    let emitUsage: ((usage: { modelContextWindow?: number; lastTokenUsage?: { inputTokens?: number } }) => void) | undefined;
    const binding: any = {
      id: 'bind-wave-mention',
      channelType: 'feishu',
      chatId: 'oc_wave_mention',
      chatKind: 'group',
      bridgeSessionId: 'sess-wave-mention',
      workingDirectory: process.cwd(),
      active: true,
    };
    const initialSession: any = {
      id: 'sess-wave-mention',
      title: 'TBS Test',
      working_directory: process.cwd(),
      runtime: {
        activeRuntime: 'agy',
        agy: { provider: 'acp', model: 'Gemini Neon' },
      },
    };
    const msg: any = {
      messageId: 'om_human_wave_0',
      text: '帮我起一条后台产线并挂定时器',
      timestamp: Date.now(),
      address: {
        channelType: 'feishu',
        channelProvider: 'feishu',
        chatId: 'oc_wave_mention',
        chatKind: 'group',
        userId: 'ou_test_user',
      },
    };

    const runPromise = runInteractiveMessage(adapter, msg, msg.text, undefined, {
      scheduleWaitSettleAfterTextMs: 30,
      streamStatusHeartbeatMs: 60_000,
      resolveInteractiveTurnEnvironment: () => ({
        binding,
        initialSession,
        classification: { kind: 'im_sdk' as const, sessionId: 'sess-wave-mention', codexThreadAvailable: false, reason: 'runtime_agy' as const },
        codexThreadId: undefined,
        streamKey: 'session:sess-wave-mention:om_human_wave_0',
      }),
      resolveInteractiveTurnRuntimeSettings: () => ({
        statusTiming: { idleStartMs: 1_000, heartbeatMs: 60_000 },
        stream: { intervalMs: 500, minDeltaChars: 10, maxChars: 2000 },
      }),
      registerInteractiveTask: (task) => { activeTask = task; },
      resetMirrorSessionForInteractiveRun: () => {},
      isCurrentInteractiveTask: (_sid, tid) => activeTask?.id === tid,
      touchInteractiveTask: () => {},
      recordInteractiveHealthStart: () => {},
      recordInteractiveHealthProgress: () => {},
      recordInteractiveHealthTool: () => {},
      recordInteractiveHealthEnd: () => {},
      beginMirrorSuppression: () => 'sup-1',
      abortMirrorSuppression: () => {},
      settleMirrorSuppression: () => {},
      releaseInteractiveTask: () => { activeTask = undefined; },
      deliverResponse: async () => ({ ok: true }),
      persistCodexThreadUpdate: () => {},
      onTurnSettled: async (_binding, streamKey, _messageId, context) => {
        settledNotices.push({ streamKey, context });
      },
      processMessageImpl: async (_b, _prompt, _onPerm, _abort, _files, onPartialText, onToolEvent, _onTask, _onStatus, _onPrep, options) => {
        emitText = onPartialText!;
        emitTool = onToolEvent!;
        emitUsage = options?.onContextUsage;
        await new Promise<void>((resolve) => { releaseTurn = resolve; });
        return {
          responseText: '最终答复',
          outboundAttachments: [],
          tokenUsage: null,
          hasError: false,
          errorMessage: '',
          permissionRequests: [],
          codexThreadId: null,
        };
      },
    });

    await delay(30);
    assert.ok(activeTask && emitText && emitTool && emitUsage);
    const sendText = emitText;
    const sendTool = emitTool;
    const sendUsage = emitUsage;

    // Wave 0: Human sent command -> starts background Shell + Run schedule -> mid-sentence stream stall WITHOUT usage_update MUST NOT settle!
    sendTool('shell-bg-1', 'Shell', 'running');
    sendTool('sched-1', 'Run schedule', 'running');
    sendText('1. **Git 清理与');
    await delay(90);
    assert.equal(settledNotices.length, 0, 'mid-sentence stall without usage_update must NOT prematurely settle as DONE');

    // Once complete reply finishes and agy emits usage_update, Wave 0 settles WITH om_human_wave_0!
    sendText('产线已启动，已设 30 分钟巡检。');
    sendUsage({ modelContextWindow: 1048576, lastTokenUsage: { inputTokens: 136000 } });
    await delay(90);
    assert.equal(settledNotices.length, 1);
    assert.deepEqual(settledNotices[0]!.context.inputMessageIds, ['om_human_wave_0']);
    assert.equal(settledNotices[0]!.context.isAutomatedWave, false);
    assert.equal(settledNotices[0]!.context.isBackgroundWaitWave, true);

    // Wave 1: Timer fires automatically -> opens a fresh card -> settles with EMPTY inputMessageIds & isAutomatedWave=true!
    sendTool('sched-1', 'Run schedule', 'complete');
    sendTool('check-cmd', 'Shell', 'running');
    sendTool('check-cmd', 'Shell', 'complete');
    sendTool('sched-2', 'Run schedule', 'running');
    sendText('产线已启动，已设 30 分钟巡检。\n\n30 分钟巡检速报：一切正常。');
    sendUsage({ modelContextWindow: 1048576, lastTokenUsage: { inputTokens: 138000 } });
    await delay(90);
    assert.equal(settledNotices.length, 2);
    assert.deepEqual(settledNotices[1]!.context.inputMessageIds, [], 'timer wakeup wave must have empty human inputMessageIds');
    assert.equal(settledNotices[1]!.context.isAutomatedWave, true);

    // Wave 2: User steers mid-wait -> opens a fresh card anchored to om_human_steer_2 -> settles WITH om_human_steer_2 & isAutomatedWave=false!
    activeTask!.onSteerInputAccepted?.({
      messageId: 'om_human_steer_2',
      text: '现在进度多少？',
      timestamp: Date.now(),
      address: msg.address,
    } as any);
    sendText('产线已启动，已设 30 分钟巡检。\n\n30 分钟巡检速报：一切正常。\n\n当前进度 146/253。');
    sendUsage({ modelContextWindow: 1048576, lastTokenUsage: { inputTokens: 140000 } });
    await delay(90);
    assert.equal(settledNotices.length, 3);
    assert.deepEqual(settledNotices[2]!.context.inputMessageIds, ['om_human_steer_2'], 'human steer wave must carry steered inputMessageId');
    assert.equal(settledNotices[2]!.context.isAutomatedWave, false);

    // Each wave opened on a distinct streamKey and finalized cleanly.
    assert.equal(startedStreams.length, 3);
    assert.equal(startedStreams[2]!.requestMessageId, 'om_human_steer_2');
    assert.equal(new Set(finalizedCards.map((c) => c.streamKey)).size, 3);

    // Finish turn cleanly while already settled -> must NOT push phantom final text or duplicate human input IDs.
    const textPushCountBeforeFinish = pushedTexts.length;
    releaseTurn();
    await runPromise;
    await delay(40);
    assert.equal(pushedTexts.length, textPushCountBeforeFinish, 'must not push final text after card already settled');
    assert.equal(settledNotices.length, 4);
    assert.deepEqual(settledNotices[3]!.context.inputMessageIds, []);
    assert.equal(finalizedCards.length, 3);
  });

  it('appends a deduplicated user card-boundary item and clears stale thinking on mid-turn agy steer while streaming', async () => {
    const pushedHistories: any[][] = [];
    const pushedStatuses: string[] = [];

    class MockFeishuCardAdapter extends RecordingAdapter {
      override readonly provider = 'feishu';
      override onStreamText() {}
      override onStreamHistory(_chatId: string, items: any[]) {
        pushedHistories.push(structuredClone(items));
      }
      override onStreamStatus(_chatId: string, status: string) {
        pushedStatuses.push(status);
      }
      override onStreamMetadata() {}
      override onStreamActions() {}
      override supportsStructuredStreamingUi() { return true; }
      override async onStreamEnd() { return true; }
    }

    const adapter = new MockFeishuCardAdapter();
    let activeTask: InteractiveTaskState | undefined;
    let releaseTurn!: () => void;
    let emitStatus: ((note: string | null) => void) | undefined;
    const binding: any = {
      id: 'bind-mid-steer',
      channelType: 'feishu',
      chatId: 'oc_mid_steer',
      chatKind: 'group',
      bridgeSessionId: 'sess-mid-steer',
      workingDirectory: process.cwd(),
      active: true,
    };
    const initialSession: any = {
      id: 'sess-mid-steer',
      title: 'Agy Steer Test',
      working_directory: process.cwd(),
      runtime: {
        activeRuntime: 'agy',
        agy: { provider: 'acp', model: 'Gemini Neon' },
      },
    };
    const msg: any = {
      messageId: 'om_initial_1',
      text: '初始问题',
      timestamp: Date.now(),
      address: {
        channelType: 'feishu',
        channelProvider: 'feishu',
        chatId: 'oc_mid_steer',
        chatKind: 'group',
        userId: 'ou_steer_user',
      },
    };

    const runPromise = runInteractiveMessage(adapter, msg, msg.text, undefined, {
      streamStatusHeartbeatMs: 60_000,
      resolveInteractiveTurnEnvironment: () => ({
        binding,
        initialSession,
        classification: { kind: 'im_sdk' as const, sessionId: 'sess-mid-steer', codexThreadAvailable: false, reason: 'runtime_agy' as const },
        codexThreadId: undefined,
        streamKey: 'session:sess-mid-steer:om_initial_1',
      }),
      resolveInteractiveTurnRuntimeSettings: () => ({
        statusTiming: { idleStartMs: 1_000, heartbeatMs: 60_000 },
        stream: { intervalMs: 500, minDeltaChars: 10, maxChars: 2000 },
      }),
      registerInteractiveTask: (task) => { activeTask = task; },
      resetMirrorSessionForInteractiveRun: () => {},
      isCurrentInteractiveTask: (_sid, tid) => activeTask?.id === tid,
      touchInteractiveTask: () => {},
      recordInteractiveHealthStart: () => {},
      recordInteractiveHealthProgress: () => {},
      recordInteractiveHealthTool: () => {},
      recordInteractiveHealthEnd: () => {},
      beginMirrorSuppression: () => 'sup-steer',
      abortMirrorSuppression: () => {},
      settleMirrorSuppression: () => {},
      releaseInteractiveTask: () => { activeTask = undefined; },
      deliverResponse: async () => ({ ok: true }),
      persistCodexThreadUpdate: () => {},
      processMessageImpl: async (_b, _prompt, _onPerm, _abort, _files, _onText, _onTool, _onTask, onStatusNote) => {
        emitStatus = onStatusNote!;
        await new Promise<void>((resolve) => { releaseTurn = resolve; });
        return {
          responseText: '回答完毕',
          outboundAttachments: [],
          tokenUsage: null,
          hasError: false,
          errorMessage: '',
          permissionRequests: [],
          codexThreadId: null,
        };
      },
    });

    await delay(30);
    assert.ok(activeTask && emitStatus);
    emitStatus('Antigravity (agy) 正在思考…');
    assert.match(pushedStatuses.at(-1) || '', /正在思考/);

    const steerMsg: any = {
      messageId: 'om_steer_live_1',
      text: '顺便帮我看下日志',
      timestamp: Date.now(),
      address: msg.address,
    };
    activeTask.onSteerInputAccepted?.(steerMsg);
    // Duplicate delivery of the exact same messageId must be ignored.
    activeTask.onSteerInputAccepted?.(steerMsg);

    const latestHistory = pushedHistories.at(-1) || [];
    const userItems = latestHistory.filter((item) => item.type === 'markdown' && item.role === 'user');
    assert.deepEqual(
      userItems.map((item) => item.content),
      ['初始问题', '顺便帮我看下日志'],
      'concurrent-prompt steer should append one user card-boundary item for Feishu splitOnUserInput rollover',
    );
    assert.doesNotMatch(pushedStatuses.at(-1) || '', /正在思考/, 'mid-turn steer should clear stale thinking note');
    assert.equal(activeTask.latestAcceptedMessageId, 'om_steer_live_1');

    releaseTurn();
    await runPromise;
  });
});
