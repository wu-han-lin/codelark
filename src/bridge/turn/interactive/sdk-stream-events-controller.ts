import type {
  StreamingHistoryItem,
  TaskProgressInfo,
} from '../../../domain/index.js';
import { stripFinalOnlyBlocksForStreaming } from '../response-assembler.js';
import {
  recordStreamActivity,
  recordStreamContentResponse,
  updateStreamStatusNote,
  type StreamState,
} from '../stream-state.js';
import type { ContextUsageInfo } from '../../../shared/progress/context-usage.js';
import type {
  InteractiveStreamFeedback,
  InteractiveStreamUiController,
} from './stream-ui-controller.js';
import {
  toolCallEventFromSdk,
} from '../../../shared/progress/tool-events.js';
import {
  applyUnifiedTurnContextUsage,
  applyUnifiedTurnHistoryModelTextSnapshot,
  applyUnifiedTurnHistoryMarkdown,
  applyUnifiedTurnHistoryUserText,
  applyUnifiedTurnThinkingSummary,
  applyUnifiedTurnTasks,
  applyUnifiedTurnThinkingNote,
  applyUnifiedTurnToolEvent,
} from '../unified-turn-state.js';

export interface InteractiveSdkStreamEventTaskState {
  lastActivityAt: number;
  lastResponseAt?: number | null;
  lastContentResponseAt?: number | null;
}

export interface CreateInteractiveSdkStreamEventsControllerParams {
  sessionId: string;
  taskId: string;
  streamState: StreamState;
  taskState: InteractiveSdkStreamEventTaskState;
  streamUi: InteractiveStreamUiController;
  streamFeedback: InteractiveStreamFeedback;
  nowMs(): number;
  isCurrentTask(sessionId: string, taskId: string): boolean;
  touchTask(sessionId: string, taskId: string): void;
  recordHealthProgress(sessionId: string, type: 'text' | 'permission_wait' | 'reasoning', detail?: string, activityAtMs?: number): void;
  recordHealthTool(sessionId: string, toolId: string, toolName: string, status: 'running' | 'complete' | 'error'): void;
  previewOnPartialText?(fullText: string): void;
  /** 检测到仅剩后台定时任务在等待且模型已静默时触发，用于封卡标 DONE 与发送完成提醒。 */
  onScheduleWaitSettled?(latestText: string): void;
  /** 定时等待封卡后收到新的模型活动时触发，用于开启新卡并恢复 [running]。 */
  onResumeFromScheduleWait?(): void;
  scheduleWaitSettleAfterTextMs?: number;
  scheduleWaitSettleSilentMs?: number;
}

export interface InteractiveSdkStreamEventsController {
  onPartialText(fullText: string): void;
  onToolEvent(
    toolId: string,
    toolName: string,
    status: 'running' | 'complete' | 'error',
    detail?: { input?: unknown; output?: string; isError?: boolean },
  ): void;
  onTaskEvent(tasks: TaskProgressInfo[]): void;
  onStatusNote(note: string | null, activityAtMs?: number): void;
  onThinkingNote(note: string): void;
  onHistoryItem(item: Extract<StreamingHistoryItem, { type: 'markdown' }>): void;
  onContextUsage(contextUsage: ContextUsageInfo): void;
  onPermissionWait(toolName: string): void;
  pushFinalCardText(text: string): void;
  /** 外部（如用户中途插话）主动唤醒时调用，取消静默计时器并复位定时等待态。 */
  notifyExternalResume(): void;
  dispose(): void;
}

export const SCHEDULE_WAIT_STATUS_NOTE = '等待后台定时任务触发…';
export const DEFAULT_SCHEDULE_WAIT_SETTLE_AFTER_TEXT_MS = 4_000;
export const DEFAULT_SCHEDULE_WAIT_SETTLE_SILENT_MS = 15_000;

function isScheduleWaitTool(toolName: string): boolean {
  return /^(?:run\s+)?schedule$/iu.test(toolName.trim());
}

function isThinkingStatusNote(note: string | null | undefined): boolean {
  return Boolean(note && /正在思考/u.test(note));
}

function hasRunningScheduleTool(streamState: StreamState): boolean {
  for (const tool of streamState.toolCalls.values()) {
    if (tool.status === 'running' && isScheduleWaitTool(tool.name)) return true;
  }
  return false;
}

function hasRunningNonScheduleTool(streamState: StreamState): boolean {
  for (const tool of streamState.toolCalls.values()) {
    if (tool.status === 'running' && !isScheduleWaitTool(tool.name)) return true;
  }
  return false;
}

export function createInteractiveSdkStreamEventsController(
  params: CreateInteractiveSdkStreamEventsControllerParams,
): InteractiveSdkStreamEventsController {
  const isCurrentTask = () => params.isCurrentTask(params.sessionId, params.taskId);
  let scheduleSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduleSettled = false;
  let textSeenSinceLatestSchedule = false;
  let latestPartialText = '';
  let disposed = false;

  const clearScheduleSettleTimer = () => {
    if (scheduleSettleTimer) {
      clearTimeout(scheduleSettleTimer);
      scheduleSettleTimer = null;
    }
  };

  const maybeResumeFromScheduleWait = () => {
    if (!scheduleSettled) return;
    scheduleSettled = false;
    textSeenSinceLatestSchedule = false;
    params.onResumeFromScheduleWait?.();
  };

  const rescheduleWaitSettlement = () => {
    clearScheduleSettleTimer();
    if (disposed || scheduleSettled || !params.onScheduleWaitSettled) return;
    if (!hasRunningScheduleTool(params.streamState) || hasRunningNonScheduleTool(params.streamState)) return;
    const delayMs = textSeenSinceLatestSchedule
      ? (params.scheduleWaitSettleAfterTextMs ?? DEFAULT_SCHEDULE_WAIT_SETTLE_AFTER_TEXT_MS)
      : (params.scheduleWaitSettleSilentMs ?? DEFAULT_SCHEDULE_WAIT_SETTLE_SILENT_MS);
    scheduleSettleTimer = setTimeout(() => {
      scheduleSettleTimer = null;
      if (disposed || scheduleSettled || !isCurrentTask()) return;
      if (!hasRunningScheduleTool(params.streamState) || hasRunningNonScheduleTool(params.streamState)) return;
      scheduleSettled = true;
      params.onScheduleWaitSettled?.(latestPartialText);
    }, delayMs);
    scheduleSettleTimer.unref?.();
  };

  const markActivity = () => {
    const now = params.nowMs();
    recordStreamActivity(params.streamState, now);
    params.taskState.lastActivityAt = params.streamState.lastActivityAtMs;
    params.touchTask(params.sessionId, params.taskId);
  };

  const markContentResponse = () => {
    const now = params.nowMs();
    recordStreamContentResponse(params.streamState, now);
    params.taskState.lastActivityAt = params.streamState.lastActivityAtMs;
    params.taskState.lastResponseAt = params.streamState.lastContentResponseAtMs;
    params.taskState.lastContentResponseAt = params.streamState.lastContentResponseAtMs;
    params.touchTask(params.sessionId, params.taskId);
  };

  const pushRunningStatus = () => {
    params.streamUi.pushRunningStatus();
    params.streamUi.syncSnapshot();
  };

  const pushStreamingText = (fullText: string) => {
    if (!params.streamUi.hasStreamingCards) return;
    params.streamFeedback.pushText(
      stripFinalOnlyBlocksForStreaming(fullText),
    );
    params.streamFeedback.pushHistory(params.streamState.historyItems);
  };

  return {
    onPartialText(fullText) {
      if (!isCurrentTask()) return;
      if (fullText.trim()) {
        maybeResumeFromScheduleWait();
        latestPartialText = fullText;
        if (hasRunningScheduleTool(params.streamState)) {
          textSeenSinceLatestSchedule = true;
        }
        markContentResponse();
        // 模型开始输出正文时清除残留的「正在思考…」；若同时挂着后台定时任务则切回定时等待提示。
        if (isThinkingStatusNote(params.streamState.statusNote)) {
          updateStreamStatusNote(
            params.streamState,
            hasRunningScheduleTool(params.streamState) ? SCHEDULE_WAIT_STATUS_NOTE : null,
            params.nowMs(),
          );
        }
      }
      params.recordHealthProgress(params.sessionId, 'text');
      params.previewOnPartialText?.(fullText);
      applyUnifiedTurnHistoryModelTextSnapshot(params.streamState, stripFinalOnlyBlocksForStreaming(fullText));
      pushStreamingText(fullText);
      pushRunningStatus();
      rescheduleWaitSettlement();
    },
    onToolEvent(toolId, toolName, status, detail) {
      if (!isCurrentTask()) return;
      const isScheduleTool = isScheduleWaitTool(toolName);
      // 定时器结束事件本身先不立刻开新卡，等模型真正开始思考/调工具/输出时再开新卡，避免取消定时产生空卡。
      if (!isScheduleTool || status === 'running') {
        maybeResumeFromScheduleWait();
      }
      markActivity();
      params.recordHealthTool(params.sessionId, toolId, toolName, status);
      applyUnifiedTurnToolEvent(params.streamState, toolCallEventFromSdk(
        toolId,
        toolName,
        status,
        detail,
      ));
      if (isScheduleTool) {
        if (status === 'running') {
          textSeenSinceLatestSchedule = false;
          updateStreamStatusNote(params.streamState, SCHEDULE_WAIT_STATUS_NOTE, params.nowMs());
        } else if (params.streamState.statusNote === SCHEDULE_WAIT_STATUS_NOTE && !hasRunningScheduleTool(params.streamState)) {
          updateStreamStatusNote(params.streamState, null, params.nowMs());
        }
      } else if (status === 'running' && isThinkingStatusNote(params.streamState.statusNote)) {
        updateStreamStatusNote(params.streamState, null, params.nowMs());
      }
      if (!scheduleSettled && params.streamUi.hasStreamingCards) {
        params.streamFeedback.pushTools(Array.from(params.streamState.toolCalls.values()));
        params.streamFeedback.pushHistory(params.streamState.historyItems);
      }
      if (!scheduleSettled) pushRunningStatus();
      rescheduleWaitSettlement();
    },
    onTaskEvent(tasks) {
      if (!isCurrentTask()) return;
      markActivity();
      applyUnifiedTurnTasks(params.streamState, tasks);
      if (!scheduleSettled && params.streamUi.hasStreamingCards) {
        params.streamFeedback.pushTasks(params.streamState.taskItems);
      }
      if (!scheduleSettled) pushRunningStatus();
    },
    onStatusNote(note, activityAtMs) {
      if (!isCurrentTask()) return;
      if (note && note.trim()) {
        maybeResumeFromScheduleWait();
      }
      const now = params.nowMs();
      const observedAt = typeof activityAtMs === 'number' && Number.isFinite(activityAtMs)
        ? Math.min(now, activityAtMs) : now;
      updateStreamStatusNote(params.streamState, note, observedAt);
      if (params.streamState.statusNote) {
        params.taskState.lastActivityAt = params.streamState.lastActivityAtMs;
        params.touchTask(params.sessionId, params.taskId);
        if (activityAtMs !== undefined) params.recordHealthProgress(params.sessionId, 'reasoning', note || undefined, observedAt);
      }
      if (!scheduleSettled) pushRunningStatus();
      rescheduleWaitSettlement();
    },
    onThinkingNote(note) {
      if (!isCurrentTask()) return;
      const normalized = note.trim();
      if (!normalized) return;
      maybeResumeFromScheduleWait();
      applyUnifiedTurnThinkingNote(params.streamState, normalized, params.nowMs());
      markActivity();
      pushRunningStatus();
      rescheduleWaitSettlement();
    },
    onHistoryItem(item) {
      if (!isCurrentTask()) return;
      const normalized = item.content.trim();
      if (!normalized) return;
      if (item.role === 'user') {
        applyUnifiedTurnHistoryUserText(params.streamState, normalized);
      } else if (item.variant === 'thinking_summary') {
        applyUnifiedTurnThinkingSummary(params.streamState, normalized);
      } else {
        applyUnifiedTurnHistoryMarkdown(params.streamState, item.role, normalized, {
          collapseTitle: item.collapseTitle,
        });
      }
      markActivity();
      if (params.streamUi.hasStreamingCards) {
        params.streamFeedback.pushHistory(params.streamState.historyItems);
      }
      pushRunningStatus();
    },
    onContextUsage(contextUsage) {
      if (!isCurrentTask()) return;
      applyUnifiedTurnContextUsage(params.streamState, contextUsage);
      markActivity();
      pushRunningStatus();
    },
    onPermissionWait(toolName) {
      params.recordHealthProgress(
        params.sessionId,
        'permission_wait',
        `当前正在等待工具 ${toolName} 的权限确认。`,
      );
      markActivity();
      pushRunningStatus();
    },
    pushFinalCardText(text) {
      if (!params.streamUi.hasStreamingCards || !text.trim()) return;
      params.streamFeedback.pushText(text);
      params.streamUi.syncSnapshot();
    },
    notifyExternalResume() {
      clearScheduleSettleTimer();
      scheduleSettled = false;
      textSeenSinceLatestSchedule = false;
    },
    dispose() {
      disposed = true;
      clearScheduleSettleTimer();
    },
  };
}
