import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStreamState } from '../../../../bridge/turn/stream-state.js';
import { createInteractiveStreamUiController } from '../../../../bridge/turn/interactive/stream-ui-controller.js';
import { createInteractiveSdkStreamEventsController } from '../../../../bridge/turn/interactive/sdk-stream-events-controller.js';
import { RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';

describe('schedule-wait wave settlement and resume', () => {
  it('settles card to completed during schedule wait, skips empty wake on timer finish, and opens a new card on real wake activity', async () => {
    const finalized: Array<{ status: string; text: string }> = [];
    const actionsPushed: unknown[] = [];
    class CardAdapter extends RecordingAdapter {
      override onStreamText() {}
      override onStreamHistory() {}
      override onStreamStatus() {}
      override onStreamMetadata() {}
      override onStreamActions(_chatId: string, rows: any) { actionsPushed.push(rows); }
      override async onStreamEnd(_chatId: string, status: 'completed' | 'interrupted' | 'error', text: string) {
        finalized.push({ status, text });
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
      scheduleWaitSettleSilentMs: 80,
      onScheduleWaitSettled: (text) => {
        settledTexts.push(text);
        void streamUi.settleScheduleWaitWave(text);
      },
      onResumeFromScheduleWait: () => {
        resumeCount += 1;
        streamUi.resumeAfterScheduleWait();
      },
    });

    try {
      // 1. Model schedules a background timer and outputs wrap-up text.
      events.onToolEvent('sched-1', 'Run schedule', 'running', { input: { DurationSeconds: 4200 } });
      events.onPartialText('任务健康运行中，已挂设 70 分钟后复查。');
      assert.equal(settledTexts.length, 0);

      // 2. After quiet window, wave settles to completed (grey DONE card).
      await delay(70);
      assert.deepEqual(settledTexts, ['任务健康运行中，已挂设 70 分钟后复查。']);
      assert.equal(streamUi.isScheduleWaitSettled(), true);
      assert.equal(finalized.length, 1);
      assert.equal(finalized[0]!.status, 'completed');

      // 3. Timer completion event alone does not wake up an empty card.
      events.onToolEvent('sched-1', 'Run schedule', 'complete', { output: 'Timer fired' });
      assert.equal(resumeCount, 0);
      assert.equal(streamUi.isScheduleWaitSettled(), true);

      // 4. Real model activity after wake-up resumes into a new wave.
      events.onToolEvent('cmd-2', 'Bash', 'running', { input: { command: 'ps aux' } });
      assert.equal(resumeCount, 1);
      assert.equal(streamUi.isScheduleWaitSettled(), false);

      // 5. Finalizing the second wave seals the second card cleanly.
      events.onPartialText('任务健康运行中，已挂设 70 分钟后复查。\n全部任务已完成！');
      const ok = await streamUi.finalizeOnce('completed', '全部任务已完成！');
      assert.equal(ok, true);
      assert.equal(finalized.length, 2);
      assert.equal(finalized[1]!.status, 'completed');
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
});
