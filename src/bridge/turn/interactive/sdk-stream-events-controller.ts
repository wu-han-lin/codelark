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

export type ScheduleWaitWakeSource = 'schedule' | 'task' | 'continuation';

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
  /** Invoked when a wave finishes replying while background schedule/task tools keep the turn open. */
  onScheduleWaitSettled?(latestText: string): void;
  /** Invoked when real model activity resumes after a background/schedule wait wave was settled. */
  onResumeFromScheduleWait?(wakeSource: ScheduleWaitWakeSource): void;
  /** Allow any running background tool (e.g. ACP background Shell/subagent/schedule) to qualify for wave settlement. */
  allowBackgroundToolWaitSettle?: boolean;
  /** Require a post-text context_usage / usage_update signal before auto-settling (prevents mid-sentence stalls on agy). */
  requireContextUsageAfterText?: boolean;
  scheduleWaitSettleAfterTextMs?: number;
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
  /** Called on external wake-up (e.g. mid-turn user steer) to cancel settle timers and advance the wave boundary. */
  notifyExternalResume(): void;
  isScheduleWaitSettled(): boolean;
  dispose(): void;
}

export const SCHEDULE_WAIT_STATUS_NOTE = '等待后台定时任务触发…';
export const DEFAULT_SCHEDULE_WAIT_SETTLE_AFTER_TEXT_MS = 6_000;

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

function hasAnyRunningTool(streamState: StreamState): boolean {
  for (const tool of streamState.toolCalls.values()) {
    if (tool.status === 'running') return true;
  }
  return false;
}

function hasBackgroundWaitCondition(
  streamState: StreamState,
  allowBackgroundToolWaitSettle: boolean,
): boolean {
  if (allowBackgroundToolWaitSettle) {
    return hasAnyRunningTool(streamState);
  }
  return hasRunningScheduleTool(streamState) && !hasRunningNonScheduleTool(streamState);
}

export function createInteractiveSdkStreamEventsController(
  params: CreateInteractiveSdkStreamEventsControllerParams,
): InteractiveSdkStreamEventsController {
  const isCurrentTask = () => params.isCurrentTask(params.sessionId, params.taskId);
  const allowBackgroundToolWaitSettle = params.allowBackgroundToolWaitSettle === true;
  const requireContextUsageAfterText = params.requireContextUsageAfterText === true;
  let scheduleSettleTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduleSettled = false;
  /** Require fresh assistant text after the latest tool call or thinking phase before auto-settling. */
  let hasTrailingAssistantText = false;
  /** Require a post-text usage_update/context_usage signal when enabled so mid-sentence stalls never settle early. */
  let hasTrailingContextUsageAfterText = false;
  let latestPartialText = '';
  let waveTextStartOffset = 0;
  let pendingWakeSource: ScheduleWaitWakeSource = 'continuation';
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
    hasTrailingAssistantText = false;
    hasTrailingContextUsageAfterText = false;
    waveTextStartOffset = latestPartialText.length;
    const source = pendingWakeSource;
    pendingWakeSource = 'continuation';
    params.onResumeFromScheduleWait?.(source);
  };

  const canSettleBackgroundWait = () => {
    if (!hasTrailingAssistantText) return false;
    if (requireContextUsageAfterText && !hasTrailingContextUsageAfterText) return false;
    return hasBackgroundWaitCondition(params.streamState, allowBackgroundToolWaitSettle);
  };

  const rescheduleWaitSettlement = () => {
    clearScheduleSettleTimer();
    if (disposed || scheduleSettled || !params.onScheduleWaitSettled) return;
    if (!canSettleBackgroundWait()) return;
    const delayMs = params.scheduleWaitSettleAfterTextMs ?? DEFAULT_SCHEDULE_WAIT_SETTLE_AFTER_TEXT_MS;
    scheduleSettleTimer = setTimeout(() => {
      scheduleSettleTimer = null;
      if (disposed || scheduleSettled || !isCurrentTask()) return;
      if (!canSettleBackgroundWait()) return;
      scheduleSettled = true;
      const waveText = latestPartialText.slice(waveTextStartOffset).trim() || latestPartialText;
      params.onScheduleWaitSettled?.(waveText);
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
        if (fullText !== latestPartialText) {
          latestPartialText = fullText;
          hasTrailingAssistantText = true;
          hasTrailingContextUsageAfterText = false;
        }
        markContentResponse();
        // Clear stale "正在思考…" once text begins; restore schedule-wait note if a schedule timer is active.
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
      // Do not open a new card solely because a background schedule/task ended; wait for real
      // model activity (thinking, new tool call, or text) so cancellations do not emit empty cards.
      if (status === 'running') {
        maybeResumeFromScheduleWait();
        hasTrailingAssistantText = false;
        hasTrailingContextUsageAfterText = false;
      } else if (scheduleSettled) {
        pendingWakeSource = isScheduleTool ? 'schedule' : 'task';
      } else if (!hasTrailingAssistantText) {
        hasTrailingContextUsageAfterText = false;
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
      if (isThinkingStatusNote(note)) {
        // Re-entering thinking after a preamble resets trailing-text readiness so long thought pauses do not settle early.
        hasTrailingAssistantText = false;
        hasTrailingContextUsageAfterText = false;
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
      hasTrailingAssistantText = false;
      hasTrailingContextUsageAfterText = false;
      applyUnifiedTurnThinkingNote(params.streamState, normalized, params.nowMs());
      markActivity();
      pushRunningStatus();
      rescheduleWaitSettlement();
    },
    onHistoryItem(item) {
      if (!isCurrentTask()) return;
      const normalized = item.content.trim();
      if (!normalized) return;
      maybeResumeFromScheduleWait();
      if (item.role === 'thinking') {
        hasTrailingAssistantText = false;
        hasTrailingContextUsageAfterText = false;
      }
      if (item.variant === 'thinking_summary') {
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
      if (hasTrailingAssistantText) {
        hasTrailingContextUsageAfterText = true;
      }
      if (!scheduleSettled) pushRunningStatus();
      rescheduleWaitSettlement();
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
      if (scheduleSettled || params.streamUi.isScheduleWaitSettled()) return;
      if (!params.streamUi.hasStreamingCards || !text.trim()) return;
      params.streamFeedback.pushText(text);
      params.streamUi.syncSnapshot();
    },
    notifyExternalResume() {
      clearScheduleSettleTimer();
      scheduleSettled = false;
      hasTrailingAssistantText = false;
      hasTrailingContextUsageAfterText = false;
      waveTextStartOffset = latestPartialText.length;
      pendingWakeSource = 'continuation';
    },
    isScheduleWaitSettled() {
      return scheduleSettled;
    },
    dispose() {
      disposed = true;
      clearScheduleSettleTimer();
    },
  };
}
