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
  /** 检测到后台定时任务/后台异步任务保持会话开启且本波回复已静默收尾时触发，用于封卡标 DONE。 */
  onScheduleWaitSettled?(latestText: string): void;
  /** 后台等待封卡后收到新的模型活动时触发，用于开启新卡并恢复 [running]。 */
  onResumeFromScheduleWait?(wakeSource: 'schedule' | 'task' | 'continuation'): void;
  /** 是否允许任意运行中的后台工具（如 ACP 后台 Shell/subagent/schedule）在模型说完回复后触发波次封卡。 */
  allowBackgroundToolWaitSettle?: boolean;
  /** 是否要求最近正文之后收到 provider 的 usage_update / context_usage 结算信号才允许自动封卡，防止流式卡顿半句话被误封 DONE。 */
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
  /** 外部（如用户中途插话）主动唤醒时调用，取消静默计时器并复位定时等待态。 */
  notifyExternalResume(): void;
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
  /** 仅在最近一次工具调用与思考之后已收到新的正文输出时才允许自动封卡，严禁把“调完工具正在思考”误封为空 DONE 卡。 */
  let hasTrailingAssistantText = false;
  /** 最近正文之后是否已收到单次推理完成的 usage_update 信号，避免流式卡顿半句话被误判为已说完。 */
  let hasTrailingContextUsageAfterText = false;
  let latestPartialText = '';
  let waveTextStartOffset = 0;
  let pendingWakeSource: 'schedule' | 'task' | 'continuation' = 'continuation';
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
      // 后台任务或定时器的结束事件本身先不立刻开新卡，等模型真正开始思考/调工具/输出时再开新卡，避免结束或取消产生空卡。
      if (status === 'running') {
        maybeResumeFromScheduleWait();
        // 模型发起新工具调用时重置“末尾已有正文”标志，防止调完工具正在思考时被提前封卡。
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
        // 模型重新进入思考状态，重置“末尾已有正文”标志，防止发完引子后长时间思考被误封卡。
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
    dispose() {
      disposed = true;
      clearScheduleSettleTimer();
    },
  };
}
