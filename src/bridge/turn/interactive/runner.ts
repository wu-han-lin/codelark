import type {
  ChannelChat,
  InboundMessage,
  OutboundAttachment,
  OutboundManualInput,
  StreamingPreviewState,
} from '../../../domain/index.js';
import type { BaseChannelAdapter, StreamingCardHandle, StructuredStreamingUiSnapshot } from '../../../channels/contracts.js';
import { BRIDGE_SHUTDOWN_REASON, RUNTIME_TURN_FINALIZED_REASON } from '../../../runtime/contracts.js';
import type { AcpCardCheckpoint } from '../../../runtime/acp/host-protocol.js';
import { enqueueDelivery } from '../../../channels/delivery/deliver.js';
import { supportsOutboundArtifacts } from '../../../channels/delivery/artifacts.js';
import { resolveStructuredStreamingUiMessageId } from '../../../channels/delivery/stream-feedback.js';
import * as engine from './sdk-conversation-engine.js';
import {
  assembleCodexFinalResponse,
  assembleSdkFinalResponse,
  stripFinalOnlyBlocksForStreaming,
} from '../response-assembler.js';
import { createStreamingArtifactDeliveryController } from '../streaming-artifact-delivery.js';
import type { ActiveBridgeTurn } from '../turn-types.js';
import {
  deliverFinalResponse,
} from '../delivery-pipeline.js';
import { createInteractiveStreamUiController } from './stream-ui-controller.js';
import { createExternalTerminalFinalizationController } from './terminal-finalization-controller.js';
import { createInteractiveSdkStreamEventsController } from './sdk-stream-events-controller.js';
import {
  buildExternalTerminalFinalResponsePlan,
  buildProcessFinalResponsePlan,
} from './final-response-plan.js';
import {
  createStreamState,
  formatStreamRuntimeStatus,
  updateStreamStatusNote,
} from '../stream-state.js';
import {
  applyUnifiedTurnHistorySystemText,
  applyUnifiedTurnHistoryUserText,
} from '../unified-turn-state.js';
import {
  buildInteractiveStreamCardMetadata,
  buildFallbackInteractiveTurnDisplayInfo,
  buildStaleTaskCompletionNotice,
  type InteractiveStreamConfig,
  type ListInteractiveTurnBindings,
  type ResolveInteractiveTurnEnvironment,
  type ResolveInteractiveTurnRuntimeSettings,
  type ResolveInteractiveTurnDisplayInfo,
} from './turn-environment.js';
import { getBridgeSessionDisplayTitle } from '../../session/display/session-display-query.js';
import {
  getSessionActiveRuntime,
  getSessionKimiSessionId,
  getSessionCodexThreadId,
  getSessionClaudeSessionId,
  getSessionCursorSessionId,
  getSessionZcodeSessionId,
  getSessionDoubaoSessionId,
  getSessionAgySessionId,
  getSessionAcpSessionId,
  getSessionRuntimeTmuxSessionName,
  getSessionWorkingDirectory,
} from '../../../domain/session-runtime.js';
import {
  resolveEffectiveClaudeProvider,
  resolveEffectiveCodexProvider,
  getSessionCodexProviderOverride,
  resolveKimiRuntimeConfig,
  resolveCursorRuntimeConfig,
  resolveZcodeRuntimeConfig,
  resolveDoubaoRuntimeConfig,
  resolveAgyRuntimeConfig,
  resolveAcpRuntimeConfig,
  resolveRuntimeMetadataConfig,
} from '../../session/support.js';
import { maskSecrets } from '../../../shared/logger.js';
import { sanitizeInput } from '../../../shared/security/validators.js';
import { formatUserPromptForDisplay } from '../../../shared/user-prompt-display.js';

/** Generate a non-zero random 31-bit integer for use as draft_id. */
function generateDraftId(): number {
  return (Math.floor(Math.random() * 0x7FFFFFFE) + 1);
}

const DEFAULT_ATTACHMENT_PROMPT = '简单地描述文件';
const MIRROR_TERMINAL_AFTER_SDK_TIMEOUT_MS = 10_000;

function extractHumanWaveInputId(message: Pick<InboundMessage, 'messageId' | 'raw'>): string | undefined {
  const id = message.messageId?.trim();
  if (!id) return undefined;
  if ((message.raw as { manualIngress?: unknown } | undefined)?.manualIngress === true) return undefined;
  if (/^(?:manual|every|then|reattach):/.test(id)) return undefined;
  return id;
}

function formatStreamingErrorForCard(
  message: string,
  context: {
    bridgeSessionId: string;
    codexThreadId?: string | null;
    workingDirectory?: string | null;
  },
): string {
  const masked = maskSecrets((message || '').trim());
  const extraLines: string[] = [];
  if (context.bridgeSessionId && !masked.includes('bridge_session_id')) {
    extraLines.push(`bridge_session_id: ${context.bridgeSessionId}`);
  }
  if (context.codexThreadId && !masked.includes('codex_thread_id')) {
    extraLines.push(`codex_thread_id: ${context.codexThreadId}`);
  }
  if (context.workingDirectory && !masked.includes('cwd:')) {
    extraLines.push(`cwd: ${context.workingDirectory}`);
  }
  const combined = [
    masked,
    extraLines.length > 0 ? `\n\n${extraLines.join('\n')}` : '',
  ].join('').trim();
  const { text, truncated } = sanitizeInput(combined || 'Unknown error', 3500);
  const suffix = truncated ? '\n\n（内容过长已截断）' : '';
  return `**Error**\n\n\`\`\`text\n${text.trim()}\n\`\`\`${suffix}`;
}

function logInteractiveTaskError(params: {
  kind: 'sdk' | 'external_terminal';
  message: string;
  bridgeSessionId: string;
  channelType: string;
  chatId: string;
  codexThreadId?: string | null;
  workingDirectory?: string | null;
}): void {
  const masked = maskSecrets((params.message || '').trim());
  const { text, truncated } = sanitizeInput(masked || 'Unknown error', 2000);
  console.error('[interactive-turn/runner] Task error:', {
    kind: params.kind,
    bridge_session_id: params.bridgeSessionId,
    channel_type: params.channelType,
    chat_id: params.chatId,
    codex_thread_id: params.codexThreadId || null,
    cwd: params.workingDirectory || null,
    error: text,
    truncated,
  });
}

function flushPreview(
  adapter: BaseChannelAdapter,
  state: StreamingPreviewState,
  config: InteractiveStreamConfig,
): void {
  if (state.degraded || !adapter.sendPreview) return;

  const text = state.pendingText.length > config.maxChars
    ? state.pendingText.slice(0, config.maxChars) + '...'
    : state.pendingText;

  state.lastSentText = text;
  state.lastSentAt = Date.now();

  adapter.sendPreview(state.chatId, text, state.draftId).then((result) => {
    if (result === 'degrade') state.degraded = true;
  }).catch(() => {});
}

export function formatInteractiveRuntimeStatus(
  elapsedMs: number,
  lastResponseAgeMs?: number | null,
  statusNote?: string | null,
): string {
  return formatStreamRuntimeStatus(elapsedMs, lastResponseAgeMs, statusNote);
}

export interface InteractiveTaskState {
  id: string;
  abortController: AbortController;
  adapter: BaseChannelAdapter;
  address: InboundMessage['address'];
  requestMessageId: string;
  latestAcceptedMessageId?: string;
  nativeTurnId?: string;
  streamKey: string;
  sessionId: string;
  hasStreamingCards: boolean;
  structuredStreamUiActive: boolean;
  lastActivityAt: number;
  lastResponseAt?: number | null;
  lastContentResponseAt?: number | null;
  streamFinalized: boolean;
  uiEnded: boolean;
  mirrorSuppressionId: string | null;
  finalizeFromExternalTerminal?(
    outcome: 'completed' | 'failed' | 'aborted',
    detail?: string,
    finalText?: string,
  ): Promise<boolean>;
  forceStop?(detail?: string): Promise<boolean>;
  /** Invoked when an active ACP turn accepts a concurrent mid-turn steer so the UI can roll over to a new reply card. */
  onSteerInputAccepted?(msg: InboundMessage): void;
}

export interface InteractiveTurnSettledContext {
  /** Human input message IDs belonging to the settled wave (empty for automated schedule/task wake-up waves). */
  inputMessageIds: string[];
  /** True when the wave was triggered by an automated background schedule/task wake-up rather than a human prompt or steer. */
  isAutomatedWave: boolean;
  /** Terminal status of the settled wave or turn. */
  status: 'completed' | 'interrupted' | 'error';
  /** True when settled mid-turn while background schedule/task tools remain running. */
  isBackgroundWaitWave?: boolean;
}

export type ForwardPermissionRequest = (
  adapter: BaseChannelAdapter,
  address: InboundMessage['address'],
  permissionRequestId: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  sessionId?: string,
  suggestions?: unknown[],
  replyToMessageId?: string,
) => void;

export type BuildStopCallbackData = (sessionId: string) => string;

export interface RunInteractiveMessageDeps {
  /** Recheck scheduled input after preparation, immediately before submission. */
  beforeInputSubmission?: () => void;
  registerInteractiveTask(task: InteractiveTaskState): void;
  registerBridgeTurn?(turn: ActiveBridgeTurn): void;
  resetMirrorSessionForInteractiveRun(sessionId: string): void;
  isCurrentInteractiveTask(sessionId: string, taskId: string): boolean;
  touchInteractiveTask(sessionId: string, taskId: string): void;
  recordInteractiveHealthStart(sessionId: string, detail?: string): void;
  recordInteractiveHealthProgress(sessionId: string, type: 'text' | 'permission_wait' | 'reasoning', detail?: string, activityAtMs?: number): void;
  recordInteractiveHealthTool(sessionId: string, toolId: string, toolName: string, status: 'running' | 'complete' | 'error'): void;
  recordInteractiveStreamUiSnapshot?(sessionId: string, snapshot: StructuredStreamingUiSnapshot): void;
  recordInteractiveHealthEnd(sessionId: string, outcome: 'completed' | 'failed' | 'aborted', detail?: string): void;
  beginMirrorSuppression(sessionId: string, promptText: string): string;
  claimDirectMirrorTurn?(sessionId: string, threadId: string, turnId: string, completed: boolean): Promise<void>;
  abortMirrorSuppression(sessionId: string, suppressionId?: string | null): void;
  settleMirrorSuppression(sessionId: string, suppressionId?: string | null, durationMs?: number): void;
  releaseInteractiveTask(sessionId: string, taskId: string): void;
  releaseBridgeTurn?(sessionId: string, taskId: string): void;
  deliverResponse(
    adapter: BaseChannelAdapter,
    address: InboundMessage['address'],
    responseText: string,
    sessionId: string,
    replyToMessageId?: string,
    attachments?: OutboundAttachment[],
  ): Promise<unknown>;
  deliverManualInput?(sourceBindingId: string, input: OutboundManualInput): Promise<void>;
  persistCodexThreadUpdate(
    sessionId: string,
    codexThreadId: string | null | undefined,
    hasError: boolean,
    errorMessage?: string | null,
  ): void;
  reconcileMirrorSubscriptions?(): Promise<void>;
  processMessageImpl?: typeof engine.processMessage;
  resolveSdkConversationRuntime?: () => engine.SdkConversationRuntime;
  resolveInteractiveTurnEnvironment: ResolveInteractiveTurnEnvironment;
  resolveInteractiveTurnRuntimeSettings: ResolveInteractiveTurnRuntimeSettings;
  forwardPermissionRequest?: ForwardPermissionRequest;
  buildStopCallbackData?: BuildStopCallbackData;
  resolveInteractiveTurnDisplayInfo?: ResolveInteractiveTurnDisplayInfo;
  listInteractiveTurnBindings?: ListInteractiveTurnBindings;
  onInputAccepted?: () => void;
  nowMs?(): number;
  setIntervalFn?(callback: () => void, intervalMs: number): unknown;
  clearIntervalFn?(handle: unknown): void;
  streamStatusIdleDetectionStartMs?: number;
  streamStatusHeartbeatMs?: number;
  scheduleWaitSettleAfterTextMs?: number;
  codexTerminalFinalizationTimeoutMs?: number;
  /** Optional lifecycle hook fired when a background-wait wave or full turn settles. */
  onTurnSettled?(
    binding: ChannelChat,
    streamKey: string,
    messageId: string | undefined,
    context: InteractiveTurnSettledContext,
  ): Promise<void> | void;
  reattachAcpTurn?: {
    turnId: string;
    card?: StreamingCardHandle;
    streamKey?: string;
  };
  onHostedAcpCardCheckpoint?: (turnId: string, card: AcpCardCheckpoint) => Promise<void> | void;
  onHostedAcpTurnDetached?: (sessionId: string, turnId: string) => void;
  onHostedAcpTurnAck?: (turnId: string) => Promise<void> | void;
}

export async function runInteractiveMessage(
  adapter: BaseChannelAdapter,
  msg: InboundMessage,
  text: string,
  attachments: InboundMessage['attachments'] | undefined,
  deps: RunInteractiveMessageDeps,
): Promise<void> {
  const turnEnvironment = deps.resolveInteractiveTurnEnvironment(msg.address, msg.messageId);
  const requestMessageId = msg.outputReplyToMessageId || msg.messageId;
  const {
    binding,
    initialSession,
    classification: turnClassification,
    codexThreadId,
    streamKey: baseStreamKey,
  } = turnEnvironment;
  let currentStreamKey = deps.reattachAcpTurn?.streamKey || baseStreamKey;
  let currentRequestMessageId = requestMessageId;
  if (deps.reattachAcpTurn?.card) {
    adapter.adoptStreamingCardHandle?.(msg.address.chatId, currentStreamKey, deps.reattachAcpTurn.card);
  }
  const nowMs = deps.nowMs ?? (() => Date.now());
  const setIntervalFn = deps.setIntervalFn ?? ((callback: () => void, intervalMs: number) => setInterval(callback, intervalMs));
  const clearIntervalFn = deps.clearIntervalFn ?? ((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>));
  const processMessageImpl = deps.processMessageImpl ?? engine.processMessage;
  const resolveDisplayInfo = deps.resolveInteractiveTurnDisplayInfo ?? ((targetBinding) => {
    if (targetBinding.id === binding.id && initialSession) {
      const displayRuntime = getSessionActiveRuntime(initialSession) || 'codex';
      const metadata = resolveRuntimeMetadataConfig(initialSession, displayRuntime, binding);
      const threadId = displayRuntime === 'acp'
        ? getSessionAcpSessionId(initialSession) || ''
        : displayRuntime === 'agy'
        ? getSessionAgySessionId(initialSession) || ''
        : displayRuntime === 'doubao'
        ? getSessionDoubaoSessionId(initialSession) || ''
        : displayRuntime === 'zcode'
        ? getSessionZcodeSessionId(initialSession) || ''
        : displayRuntime === 'cursor'
        ? getSessionCursorSessionId(initialSession) || ''
        : displayRuntime === 'kimi'
        ? getSessionKimiSessionId(initialSession) || ''
        : displayRuntime === 'claude'
          ? getSessionClaudeSessionId(initialSession) || ''
          : getSessionCodexThreadId(initialSession) || '';
      const executionProvider = displayRuntime === 'acp'
        ? resolveAcpRuntimeConfig(initialSession, binding).provider
        : displayRuntime === 'agy'
        ? resolveAgyRuntimeConfig(initialSession, binding).provider
        : displayRuntime === 'doubao'
        ? resolveDoubaoRuntimeConfig(initialSession, binding).provider
        : displayRuntime === 'zcode'
        ? resolveZcodeRuntimeConfig(initialSession, binding).provider
        : displayRuntime === 'cursor'
        ? resolveCursorRuntimeConfig(initialSession, binding).provider
        : displayRuntime === 'kimi'
        ? resolveKimiRuntimeConfig(initialSession, binding).provider
        : displayRuntime === 'claude'
          ? resolveEffectiveClaudeProvider(initialSession, binding)
          : resolveEffectiveCodexProvider(initialSession, binding);
      return {
        title: getBridgeSessionDisplayTitle(initialSession),
        bridgeSessionId: initialSession.id,
        threadId,
        runtime: displayRuntime,
        executionProvider,
        creatorKind: 'bridge',
        reasoningEffort: metadata.reasoningEffort,
        model: metadata.model,
      };
    }
    return buildFallbackInteractiveTurnDisplayInfo(targetBinding);
  });
  const runtimeSettings = deps.resolveInteractiveTurnRuntimeSettings(adapter.provider);
  const activeRuntime = getSessionActiveRuntime(initialSession) || 'codex';
  const isClaudeMirrorTurn = activeRuntime === 'claude' && resolveEffectiveClaudeProvider(initialSession, binding) !== 'sdk';
  const isProtocolTurn = activeRuntime === 'codex' && Boolean(initialSession?.runtime?.codex?.appServerEndpoint);
  const isCodexMirrorTurn = !isProtocolTurn
    && activeRuntime === 'codex'
    && (getSessionCodexProviderOverride(initialSession) === 'tmux'
      || Boolean(getSessionRuntimeTmuxSessionName(initialSession)));
  const isKimiMirrorTurn = activeRuntime === 'kimi';
  const isCursorAcpTurn = activeRuntime === 'cursor' && resolveCursorRuntimeConfig(initialSession, binding).provider === 'acp';
  const isDoubaoAcpTurn = activeRuntime === 'doubao';
  const isAgyAcpTurn = activeRuntime === 'agy';
  const isGenericAcpTurn = activeRuntime === 'acp';
  const isAnyAcpTurn = isCursorAcpTurn || isDoubaoAcpTurn || isAgyAcpTurn || isGenericAcpTurn;
  const isCursorTranscriptTurn = activeRuntime === 'cursor' && !isCursorAcpTurn;
  const isZcodeTranscriptTurn = activeRuntime === 'zcode';
  const isRuntimeMirrorTurn = isClaudeMirrorTurn || isCodexMirrorTurn || isKimiMirrorTurn;
  const initialCodexThreadId = getSessionCodexThreadId(initialSession) || codexThreadId || '';
  let observedCodexThreadId = codexThreadId || '';
  const useInteractiveStreamUi = !isRuntimeMirrorTurn;
  const useStatusStreamUi = useInteractiveStreamUi || isRuntimeMirrorTurn;
  const useMessageLifecycle = useInteractiveStreamUi;
  const streamStatusIdleDetectionStartMs = Math.max(
    0,
    deps.streamStatusIdleDetectionStartMs ?? runtimeSettings.statusTiming.idleStartMs,
  );
  const streamStatusHeartbeatMs = Math.max(
    1_000,
    deps.streamStatusHeartbeatMs ?? runtimeSettings.statusTiming.heartbeatMs,
  );

  let messageStartCalled = false;
  const ensureMessageStarted = () => {
    if (!useMessageLifecycle) return;
    if (messageStartCalled) return;
    adapter.onMessageStart?.(msg.address.chatId, currentStreamKey, currentRequestMessageId);
    messageStartCalled = true;
  };

  const taskAbort = new AbortController();
  const taskId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const taskStartedAt = nowMs();
  let cursorInputAccepted = false;
  const streamState = createStreamState(taskStartedAt);
  const externalTerminal = createExternalTerminalFinalizationController({
    abortSignal: taskAbort.signal,
    hasCodexThread: () => Boolean(observedCodexThreadId),
    isCurrentTask: () => deps.isCurrentInteractiveTask(binding.bridgeSessionId, taskId),
    isAborted: () => taskAbort.signal.aborted,
    abortTask: () => taskAbort.abort(RUNTIME_TURN_FINALIZED_REASON),
    finalizationTimeoutMs: deps.codexTerminalFinalizationTimeoutMs,
  });
  deps.resetMirrorSessionForInteractiveRun(binding.bridgeSessionId);
  const taskState: InteractiveTaskState = {
    id: taskId,
    abortController: taskAbort,
    adapter,
    address: msg.address,
    requestMessageId,
    streamKey: currentStreamKey,
    sessionId: binding.bridgeSessionId,
    hasStreamingCards: false,
    structuredStreamUiActive: false,
    lastActivityAt: taskStartedAt,
    lastResponseAt: null,
    lastContentResponseAt: null,
    streamFinalized: false,
    uiEnded: false,
    mirrorSuppressionId: null,
    finalizeFromExternalTerminal: async (outcome, detail, finalText) => {
      if (isCursorTranscriptTurn && !cursorInputAccepted) return false;
      return externalTerminal.finalize(outcome, detail, finalText);
    },
  };
  deps.registerInteractiveTask(taskState);
  deps.registerBridgeTurn?.({
    id: taskId,
    sessionId: binding.bridgeSessionId,
    kind: turnClassification.kind,
    origin: 'im',
    progressSource: isCodexMirrorTurn ? 'codex_jsonl' : isClaudeMirrorTurn ? 'claude_jsonl' : isKimiMirrorTurn ? 'kimi_jsonl' : isCursorTranscriptTurn ? 'cursor_jsonl' : isZcodeTranscriptTurn ? 'zcode_sqlite' : 'sdk_stream',
    finalSource: isCodexMirrorTurn || (!isProtocolTurn && turnClassification.kind === 'im_codex_reuse')
      ? 'codex_task_complete'
      : isClaudeMirrorTurn
        ? 'claude_task_complete'
        : isKimiMirrorTurn
          ? 'kimi_task_complete'
          : isCursorTranscriptTurn
            ? 'cursor_task_complete'
            : isZcodeTranscriptTurn
              ? 'zcode_task_complete'
          : 'sdk_result',
    runtime: activeRuntime,
    codexThreadId: turnClassification.codexThreadId,
    runtimeThreadId: activeRuntime === 'claude'
      ? getSessionClaudeSessionId(initialSession)
      : activeRuntime === 'cursor'
        ? getSessionCursorSessionId(initialSession)
      : activeRuntime === 'kimi'
        ? getSessionKimiSessionId(initialSession)
        : activeRuntime === 'zcode'
          ? getSessionZcodeSessionId(initialSession)
          : activeRuntime === 'doubao'
            ? getSessionDoubaoSessionId(initialSession)
          : activeRuntime === 'agy'
            ? getSessionAgySessionId(initialSession)
          : activeRuntime === 'acp'
            ? getSessionAcpSessionId(initialSession)
        : turnClassification.codexThreadId,
    requestMessageId,
    streamKey: currentStreamKey,
    startedAt: taskStartedAt,
  });
  deps.recordInteractiveHealthStart(binding.bridgeSessionId);

  let previewState: StreamingPreviewState | null = null;
  const caps = adapter.getPreviewCapabilities?.(msg.address.chatId) ?? null;
  if (caps?.supported) {
    previewState = {
      draftId: generateDraftId(),
      chatId: msg.address.chatId,
      lastSentText: '',
      lastSentAt: 0,
      degraded: false,
      throttleTimer: null,
      pendingText: '',
    };
  }

  const streamCfg = previewState ? runtimeSettings.stream : null;
  const previewOnPartialText = (previewState && streamCfg) ? (fullText: string) => {
    const ps = previewState!;
    const cfg = streamCfg!;
    if (ps.degraded) return;
    const sanitizedText = stripFinalOnlyBlocksForStreaming(fullText);

    ps.pendingText = sanitizedText.length > cfg.maxChars
      ? sanitizedText.slice(0, cfg.maxChars) + '...'
      : sanitizedText;

    const delta = ps.pendingText.length - ps.lastSentText.length;
    const elapsed = Date.now() - ps.lastSentAt;

    if (delta < cfg.minDeltaChars && ps.lastSentAt > 0) {
      if (!ps.throttleTimer) {
        ps.throttleTimer = setTimeout(() => {
          ps.throttleTimer = null;
          if (!ps.degraded) flushPreview(adapter, ps, cfg);
        }, cfg.intervalMs);
      }
      return;
    }

    if (elapsed < cfg.intervalMs && ps.lastSentAt > 0) {
      if (!ps.throttleTimer) {
        ps.throttleTimer = setTimeout(() => {
          ps.throttleTimer = null;
          if (!ps.degraded) flushPreview(adapter, ps, cfg);
        }, cfg.intervalMs - elapsed);
      }
      return;
    }

    if (ps.throttleTimer) {
      clearTimeout(ps.throttleTimer);
      ps.throttleTimer = null;
    }
    flushPreview(adapter, ps, cfg);
  } : undefined;

  const buildCardMetadata = () => {
    const metadata = buildInteractiveStreamCardMetadata(binding, resolveDisplayInfo);
    const sessionTitle = initialSession ? getBridgeSessionDisplayTitle(initialSession).trim() : '';
    return sessionTitle ? { ...metadata, title: sessionTitle } : metadata;
  };
  const cardMetadata = buildCardMetadata();

  let previewEnded = false;
  const endPreviewOnce = () => {
    if (previewEnded) return;
    previewEnded = true;
    if (!previewState) return;
    if (previewState.throttleTimer) {
      clearTimeout(previewState.throttleTimer);
      previewState.throttleTimer = null;
    }
    adapter.endPreview?.(msg.address.chatId, previewState.draftId);
  };

  const streamUi = createInteractiveStreamUiController({
    adapter,
    channelType: adapter.channelType,
    chatId: msg.address.chatId,
    streamKey: currentStreamKey,
    sessionId: binding.bridgeSessionId,
    streamState,
    taskState,
    statusTiming: {
      idleStartMs: streamStatusIdleDetectionStartMs,
      heartbeatMs: streamStatusHeartbeatMs,
    },
    stopCallbackData: deps.buildStopCallbackData?.(binding.bridgeSessionId),
    deferUntilContent: isDoubaoAcpTurn && Boolean(deps.reattachAcpTurn) && !deps.reattachAcpTurn?.card,
    nowMs,
    setIntervalFn,
    clearIntervalFn,
    ensureStarted: ensureMessageStarted,
    isCurrentTask: () => deps.isCurrentInteractiveTask(binding.bridgeSessionId, taskId),
    isAborted: () => taskAbort.signal.aborted,
    endPreview: endPreviewOnce,
    normalizeFinalText: (finalText) => assembleCodexFinalResponse({ text: finalText }).text,
    recordSnapshot: deps.recordInteractiveStreamUiSnapshot,
    getPendingUserInput: () => deps.resolveSdkConversationRuntime?.().store.getSession(binding.bridgeSessionId)?.pending_user_input,
  });
  const streamingArtifacts = !isRuntimeMirrorTurn
    && !msg.address.cloudDocument
    && supportsOutboundArtifacts(adapter.provider)
    ? createStreamingArtifactDeliveryController({
        deliver: async (outboundAttachments) => {
          const streamMessageId = await resolveStructuredStreamingUiMessageId({
            adapter,
            chatId: msg.address.chatId,
            streamKey: currentStreamKey,
          });
          const queued = enqueueDelivery(adapter, msg.address, () => deliverFinalResponse({
            adapter,
            address: msg.address,
            sessionId: binding.bridgeSessionId,
            replyToMessageId: streamMessageId || currentRequestMessageId,
            deliverResponse: deps.deliverResponse,
          }, assembleSdkFinalResponse({ attachments: outboundAttachments }), {
            skipText: true,
            reportAttachmentErrors: false,
          }), {
            queueClass: 'interactive',
          });
          return queued.completion;
        },
        onDeliveryError(error, outboundAttachments) {
          console.warn('[interactive-turn/runner] Streaming artifact delivery failed:', {
            bridge_session_id: binding.bridgeSessionId,
            channel_type: msg.address.channelType,
            chat_id: msg.address.chatId,
            attachment_count: outboundAttachments.length,
            error,
          });
        },
      })
    : null;
  taskState.hasStreamingCards = useInteractiveStreamUi && streamUi.hasStreamingCards;
  if (useInteractiveStreamUi) {
    streamUi.pushMetadata(cardMetadata);
  }
  const initialHumanInputId = extractHumanWaveInputId(msg);
  let scheduleWaveIndex = 0;
  let currentWaveIsAutomated = !initialHumanInputId;
  const acceptedSteerIds = new Set<string>();
  const waveHumanInputIds = new Set<string>();
  const settledWaveHumanInputIds = new Set<string>();
  if (initialHumanInputId) {
    acceptedSteerIds.add(initialHumanInputId);
    waveHumanInputIds.add(initialHumanInputId);
  }
  const collectCurrentWaveHumanInputIds = (): string[] =>
    [...waveHumanInputIds].filter((id) => !settledWaveHumanInputIds.has(id));

  const sdkStreamEvents = createInteractiveSdkStreamEventsController({
    sessionId: binding.bridgeSessionId,
    taskId,
    streamState,
    taskState,
    streamUi,
    streamFeedback: streamUi.feedback,
    nowMs,
    isCurrentTask: deps.isCurrentInteractiveTask,
    touchTask: deps.touchInteractiveTask,
    recordHealthProgress: deps.recordInteractiveHealthProgress,
    recordHealthTool: deps.recordInteractiveHealthTool,
    previewOnPartialText,
    ...(useInteractiveStreamUi && !isRuntimeMirrorTurn ? {
      allowBackgroundToolWaitSettle: isAnyAcpTurn,
      requireContextUsageAfterText: isAgyAcpTurn,
      ...(deps.scheduleWaitSettleAfterTextMs !== undefined
        ? { scheduleWaitSettleAfterTextMs: deps.scheduleWaitSettleAfterTextMs }
        : {}),
      onScheduleWaitSettled: (latestText) => {
        const waveIndex = ++scheduleWaveIndex;
        const settledStreamKey = currentStreamKey;
        const waveNoticeKey = `${baseStreamKey}:schedule-wave:${waveIndex}`;
        const waveInputIds = collectCurrentWaveHumanInputIds();
        const waveAutomated = currentWaveIsAutomated;
        void enqueueDelivery(adapter, msg.address, async () => {
          if (finalDeliveryCompletion || currentStreamKey !== settledStreamKey || !sdkStreamEvents.isScheduleWaitSettled()) {
            return { ok: true };
          }
          const completionMessageId = deps.onTurnSettled
            ? await resolveStructuredStreamingUiMessageId({ adapter, chatId: msg.address.chatId, streamKey: settledStreamKey }) || undefined
            : undefined;
          const settled = await streamUi.settleScheduleWaitWave(latestText);
          if (!settled) return { ok: true };
          if (messageStartCalled) {
            adapter.onMessageEnd?.(msg.address.chatId, settledStreamKey);
          }
          for (const id of waveInputIds) {
            waveHumanInputIds.delete(id);
            settledWaveHumanInputIds.add(id);
          }
          await deps.onTurnSettled?.(binding, waveNoticeKey, completionMessageId, {
            inputMessageIds: waveInputIds,
            isAutomatedWave: waveAutomated,
            status: 'completed',
            isBackgroundWaitWave: true,
          });
          return { ok: true };
        }, { queueClass: 'interactive' });
      },
      onResumeFromScheduleWait: (wakeSource) => {
        const nextWaveIndex = ++scheduleWaveIndex;
        const nextStreamKey = `${baseStreamKey}:wave:${nextWaveIndex}`;
        // Automated background wake-up wave contains no human input.
        waveHumanInputIds.clear();
        currentWaveIsAutomated = true;
        // Keep only post-wakeup history on the new card; preserve historyTextSnapshot
        // so cumulative model text slices only the new delta.
        streamState.historyItems = [];
        applyUnifiedTurnHistorySystemText(
          streamState,
          wakeSource === 'schedule'
            ? '⏰ 后台定时任务已触发，继续执行'
            : wakeSource === 'task'
              ? '⏰ 后台任务已触发，继续执行'
              : '🔄 模型继续输出',
        );
        currentStreamKey = nextStreamKey;
        taskState.streamKey = nextStreamKey;
        messageStartCalled = false;
        streamUi.resumeAfterScheduleWait(nextStreamKey);
        streamUi.pushMetadata(cardMetadata);
        streamUi.startStatusHeartbeat();
        streamUi.feedback.pushHistory(streamState.historyItems);
        lastSyncedCardSig = '';
        void syncHostedCardCheckpoint(true);
      },
    } : {}),
  });

  const endMessageUiOnce = () => {
    if (taskState.uiEnded) return;
    if (messageStartCalled) {
      adapter.onMessageEnd?.(msg.address.chatId, currentStreamKey);
    }
    taskState.uiEnded = true;
  };

  let finalDeliveryCompletion: Promise<boolean> | null = null;
  let suppressEmptyCloudReplay = false;
  const enqueueFinalUiWork = (
    status: 'completed' | 'interrupted' | 'error',
    responseText: string,
    deliveryResponse?: Parameters<typeof deliverFinalResponse>[1],
    deliveryOptions?: {
      skipText?: boolean;
      skipTextWhenCardFinalized?: boolean;
    },
  ): Promise<boolean> => {
    if (finalDeliveryCompletion) return finalDeliveryCompletion;
    const queued = enqueueDelivery(adapter, msg.address, async () => {
      const targetStreamKey = currentStreamKey;
      const completionMessageId = deps.onTurnSettled
        ? await resolveStructuredStreamingUiMessageId({ adapter, chatId: msg.address.chatId, streamKey: targetStreamKey }) || undefined
        : undefined;
      const cardFinalized = await streamUi.finalizeOnce(status, responseText);
      const result = !deliveryResponse
        ? { ok: true as const }
        : await deliverFinalResponse({
            adapter,
            address: msg.address,
            sessionId: binding.bridgeSessionId,
            replyToMessageId: currentRequestMessageId,
            deliverResponse: deps.deliverResponse,
            deliverManualInput: deps.deliverManualInput
              ? (input) => deps.deliverManualInput!(binding.id, input)
              : undefined,
          }, deliveryResponse, {
            ...deliveryOptions,
            skipText: Boolean(deliveryOptions?.skipText) || (
              Boolean(deliveryOptions?.skipTextWhenCardFinalized) && cardFinalized
            ),
          });
      if (result.ok && deps.onTurnSettled) {
        const waveInputIds = status === 'completed' ? collectCurrentWaveHumanInputIds() : [];
        for (const id of waveInputIds) {
          waveHumanInputIds.delete(id);
          settledWaveHumanInputIds.add(id);
        }
        const messageId = completionMessageId || ('messageId' in result ? result.messageId : undefined);
        await deps.onTurnSettled(binding, targetStreamKey, messageId, {
          inputMessageIds: waveInputIds,
          isAutomatedWave: currentWaveIsAutomated,
          status,
          isBackgroundWaitWave: false,
        });
      }
      return result;
    }, { queueClass: 'interactive' });
    finalDeliveryCompletion = queued.completion.then((result) => {
      endMessageUiOnce();
      const finalized = taskState.streamFinalized || !streamUi.hasStreamingCards;
      externalTerminal.settleCompletion(finalized);
      return result.ok && finalized;
    });
    return finalDeliveryCompletion;
  };

  if (useInteractiveStreamUi) {
    streamUi.startStatusHeartbeat();
  }

  let finalOutcome: 'completed' | 'failed' | 'aborted' = 'failed';
  let finalOutcomeDetail: string | undefined;
  let shouldRecordHealthEnd = true;
  let forceStopStarted = false;
  let runtimeMirrorActivated = false;
  let preparedPromptText: string | null = null;
  let activeHostedTurnId: string | undefined = deps.reattachAcpTurn?.turnId;
  let detachedFromHostedTurn = false;
  let lastSyncedCardSig = '';
  let cardCheckpointTimer: ReturnType<typeof setInterval> | null = null;

  const syncHostedCardCheckpoint = async (force = false): Promise<void> => {
    if (!activeHostedTurnId || !deps.onHostedAcpCardCheckpoint) return;
    const checkpointStreamKey = currentStreamKey;
    const handle = adapter.getStreamingCardHandle?.(msg.address.chatId, checkpointStreamKey);
    if (!handle) return;
    const sig = `${checkpointStreamKey}:${handle.cardId}:${handle.sequence}`;
    if (!force && sig === lastSyncedCardSig) return;
    lastSyncedCardSig = sig;
    try {
      await deps.onHostedAcpCardCheckpoint(activeHostedTurnId, {
        channelType: msg.address.channelType,
        chatId: msg.address.chatId,
        streamKey: checkpointStreamKey,
        ...handle,
      });
    } catch {
      // Best effort checkpoint sync.
    }
  };

  if (deps.onHostedAcpCardCheckpoint && isAnyAcpTurn) {
    cardCheckpointTimer = setInterval(() => {
      void syncHostedCardCheckpoint(false);
    }, 2_000);
    cardCheckpointTimer.unref?.();
  }

  const ensureMirrorSuppression = (promptText: string | null | undefined): void => {
    if (isProtocolTurn || isRuntimeMirrorTurn || isCursorTranscriptTurn || taskState.mirrorSuppressionId) return;
    const normalizedPrompt = (promptText || '').trim();
    if (!normalizedPrompt) return;
    taskState.mirrorSuppressionId = deps.beginMirrorSuppression(binding.bridgeSessionId, promptText || '');
  };

  taskState.onSteerInputAccepted = (steeredMsg) => {
    const steeredId = extractHumanWaveInputId(steeredMsg);
    if (!steeredId || acceptedSteerIds.has(steeredId)) return;
    acceptedSteerIds.add(steeredId);
    const resumingFromScheduleWait = streamUi.isScheduleWaitSettled() || sdkStreamEvents.isScheduleWaitSettled();
    sdkStreamEvents.notifyExternalResume();
    waveHumanInputIds.add(steeredId);
    currentWaveIsAutomated = false;
    const steeredDisplay = formatUserPromptForDisplay(
      steeredMsg.text.trim() || DEFAULT_ATTACHMENT_PROMPT,
      steeredMsg.contextText,
    );
    // Cursor and Doubao ACP emit native user history items via codelark_steer_update /
    // user_message_chunk when a steer is consumed or auto-continued. Concurrent-prompt ACP
    // runtimes (e.g. agy / generic ACP) do not echo steered prompts and need an explicit
    // user boundary item so Feishu rolls over into a new reply card.
    const runtimeEmitsSteerUserHistory = isCursorAcpTurn || isDoubaoAcpTurn;
    if (resumingFromScheduleWait) {
      const nextWaveIndex = ++scheduleWaveIndex;
      const nextStreamKey = `${baseStreamKey}:steer:${nextWaveIndex}`;
      streamState.historyItems = [];
      if (!runtimeEmitsSteerUserHistory) {
        applyUnifiedTurnHistoryUserText(streamState, steeredDisplay);
      }
      updateStreamStatusNote(streamState, null, nowMs());
      currentStreamKey = nextStreamKey;
      currentRequestMessageId = steeredId;
      taskState.streamKey = nextStreamKey;
      taskState.latestAcceptedMessageId = steeredId;
      messageStartCalled = false;
      streamUi.resumeAfterScheduleWait(nextStreamKey);
      if (useInteractiveStreamUi) {
        streamUi.pushMetadata(cardMetadata);
        streamUi.startStatusHeartbeat();
        if (streamState.historyItems.length > 0) {
          streamUi.feedback.pushHistory(streamState.historyItems);
        }
        streamUi.pushRunningStatus();
        lastSyncedCardSig = '';
        void syncHostedCardCheckpoint(true);
      }
      return;
    }
    updateStreamStatusNote(streamState, null, nowMs());
    taskState.latestAcceptedMessageId = steeredId;
    if (!runtimeEmitsSteerUserHistory) {
      applyUnifiedTurnHistoryUserText(streamState, steeredDisplay);
      if (useInteractiveStreamUi) {
        const stopCallbackData = deps.buildStopCallbackData?.(binding.bridgeSessionId);
        if (stopCallbackData) {
          streamUi.feedback.pushActions([[{ text: '停止', callbackData: stopCallbackData, type: 'danger' }]]);
        }
        streamUi.feedback.pushHistory(streamState.historyItems);
        streamUi.pushRunningStatus();
        void syncHostedCardCheckpoint(true);
      }
    }
  };

  taskState.forceStop = async (detail = '任务已收到停止请求。') => {
    if (forceStopStarted) return true;
    forceStopStarted = true;
    finalOutcome = 'aborted';
    finalOutcomeDetail = detail;
    taskAbort.abort();
    streamUi.stopStatusUpdates();
    try {
      void enqueueFinalUiWork('interrupted', detail);
    } catch {
      // Force stop must release the session even if remote UI cleanup fails.
    }
    return true;
  };

  try {
    const promptText = text || (attachments && attachments.length > 0 ? DEFAULT_ATTACHMENT_PROMPT : '');
    if (useInteractiveStreamUi && !isCursorTranscriptTurn && msg.text.trim()) {
      applyUnifiedTurnHistoryUserText(streamState, formatUserPromptForDisplay(msg.text, msg.contextText));
      streamUi.feedback.pushHistory(streamState.historyItems);
    }

    const processPromise = processMessageImpl(
      binding,
      promptText,
      async (perm) => {
        if (!deps.forwardPermissionRequest) {
          throw new Error('Interactive turn permission forwarding port is not configured');
        }
        deps.forwardPermissionRequest(
          adapter,
          msg.address,
          perm.permissionRequestId,
          perm.toolName,
          perm.toolInput,
          binding.bridgeSessionId,
          perm.suggestions,
          requestMessageId,
        );
        sdkStreamEvents.onPermissionWait(perm.toolName);
      },
      taskAbort.signal,
      attachments && attachments.length > 0 ? attachments : undefined,
      useInteractiveStreamUi ? sdkStreamEvents.onPartialText : undefined,
      useInteractiveStreamUi ? sdkStreamEvents.onToolEvent : undefined,
      useInteractiveStreamUi ? sdkStreamEvents.onTaskEvent : undefined,
      useStatusStreamUi ? sdkStreamEvents.onStatusNote : undefined,
      (preparedPrompt) => {
        deps.beforeInputSubmission?.();
        preparedPromptText = preparedPrompt;
        if (!isProtocolTurn && (isCodexMirrorTurn || turnClassification.kind === 'im_codex_reuse')) {
          externalTerminal.expectCodexTerminalFinal();
        }
        if (initialCodexThreadId || isCursorTranscriptTurn || isZcodeTranscriptTurn) {
          ensureMirrorSuppression(preparedPrompt);
        }
      },
      {
        isCurrentTask: () => deps.isCurrentInteractiveTask(binding.bridgeSessionId, taskId),
        onInputAccepted: () => { cursorInputAccepted = true; deps.onInputAccepted?.(); },
        acpTurnContext: {
          channelType: msg.address.channelType,
          chatId: msg.address.chatId,
          requestMessageId,
          userText: formatUserPromptForDisplay(msg.text, msg.contextText),
        },
        reattachAcpTurnId: deps.reattachAcpTurn?.turnId,
        onHostedAcpTurn: (turnId) => {
          activeHostedTurnId = turnId;
          void syncHostedCardCheckpoint(true);
        },
        onNativeTurn: (threadId, turnId, completed) => deps.claimDirectMirrorTurn?.(binding.bridgeSessionId, threadId, turnId, completed) || Promise.resolve(),
        expandToolCalls: true,
        streamPreview: {
          includeToolSnippets: useInteractiveStreamUi && !streamUi.hasStreamingCards,
        },
        onThinkingNote: useStatusStreamUi ? sdkStreamEvents.onThinkingNote : undefined,
        onHistoryItem: useInteractiveStreamUi ? sdkStreamEvents.onHistoryItem : undefined,
        onHistoryReplayComplete: () => adapter.onStreamHistoryReplayComplete?.(msg.address.chatId, currentStreamKey),
        onAnswerText: streamingArtifacts?.observeAnswerText,
        onContextUsage: useInteractiveStreamUi ? sdkStreamEvents.onContextUsage : undefined,
        onRuntimeIdentity: async (identity) => {
          if (identity.model) {
            const metadata = buildCardMetadata();
            const tags = (metadata.tags || []).filter((tag) => !tag.toLowerCase().startsWith('model:'));
            streamUi.pushMetadata({ ...metadata, tags: [...tags, `model:${identity.model}`] });
          }
          if (isAnyAcpTurn) return;
          if (identity.runtime === 'claude' || identity.runtime === 'kimi' || identity.runtime === 'cursor' || identity.runtime === 'zcode') {
            ensureMirrorSuppression(preparedPromptText);
            runtimeMirrorActivated = true;
            await deps.reconcileMirrorSubscriptions?.();
            return;
          }
          if (identity.runtime === 'codex' && isCodexMirrorTurn) {
            if (identity.runtime === 'codex') observedCodexThreadId = identity.sessionId;
            runtimeMirrorActivated = true;
            await deps.reconcileMirrorSubscriptions?.();
            return;
          }
          if (identity.runtime === 'codex') {
            observedCodexThreadId = identity.sessionId;
            // status persists the endpoint before this callback; the broker also scans pending requests.
            await deps.reconcileMirrorSubscriptions?.();
          }
          ensureMirrorSuppression(preparedPromptText);
        },
      },
      deps.resolveSdkConversationRuntime?.(),
    );
    const raced = await externalTerminal.raceProcess(processPromise);

    if (raced.kind === 'external') {
      processPromise.catch(() => {});
      await streamingArtifacts?.close();
      finalOutcome = raced.terminal.outcome;
      finalOutcomeDetail = raced.terminal.detail;
      const streamEndStatus = raced.terminal.outcome === 'completed'
        ? 'completed'
        : raced.terminal.outcome === 'aborted'
          ? 'interrupted'
          : 'error';
      if (streamEndStatus === 'error' && !taskAbort.signal.aborted) {
        logInteractiveTaskError({
          kind: 'external_terminal',
          message: raced.terminal.detail || 'External terminal failed',
          bridgeSessionId: binding.bridgeSessionId,
          channelType: msg.address.channelType,
          chatId: msg.address.chatId,
          codexThreadId: getSessionCodexThreadId(initialSession) || null,
          workingDirectory: getSessionWorkingDirectory(initialSession) || null,
        });
      }
      const staleTaskNotice = buildStaleTaskCompletionNotice(msg.address, binding, {
        listChannelChats: deps.listInteractiveTurnBindings,
        resolveDisplayInfo,
      });
      const finalResponsePlan = buildExternalTerminalFinalResponsePlan({
        terminal: raced.terminal,
        staleTaskNotice,
        aborted: taskAbort.signal.aborted,
        formatErrorCard: (message) => formatStreamingErrorForCard(message, {
          bridgeSessionId: binding.bridgeSessionId,
          codexThreadId: getSessionCodexThreadId(initialSession) || null,
          workingDirectory: getSessionWorkingDirectory(initialSession) || null,
        }),
      });
      if (streamingArtifacts && finalResponsePlan.deliveryResponse) {
        finalResponsePlan.deliveryResponse.attachments = streamingArtifacts.withoutDelivered(
          finalResponsePlan.deliveryResponse.attachments,
        );
      }
      const mirrorWillDeliverFinal = isRuntimeMirrorTurn && runtimeMirrorActivated;
      const skipTextDeliveryForExistingCard = !isRuntimeMirrorTurn && streamUi.shouldSkipTextDelivery();
      if (!mirrorWillDeliverFinal) {
        sdkStreamEvents.pushFinalCardText(finalResponsePlan.cardText);
      }
      const finalization = enqueueFinalUiWork(
        finalResponsePlan.streamEndStatus,
        mirrorWillDeliverFinal ? '' : finalResponsePlan.cardText,
        !mirrorWillDeliverFinal ? finalResponsePlan.deliveryResponse || undefined : undefined,
        {
          skipText: skipTextDeliveryForExistingCard,
          skipTextWhenCardFinalized: finalResponsePlan.skipTextWhenCardFinalized,
        },
      );
      void finalization;
      return;
    }

    const result = raced.result;
    if (result.hostedTurnId) {
      activeHostedTurnId = result.hostedTurnId;
    }
    if (result.detached || (taskAbort.signal.reason === BRIDGE_SHUTDOWN_REASON && activeHostedTurnId)) {
      detachedFromHostedTurn = true;
      if (activeHostedTurnId) deps.onHostedAcpTurnDetached?.(binding.bridgeSessionId, activeHostedTurnId);
      await syncHostedCardCheckpoint(true);
      shouldRecordHealthEnd = false;
      return;
    }
    if (result.suppressEmptyCloudReplay) {
      suppressEmptyCloudReplay = true;
      finalOutcome = result.outcome || 'completed';
      externalTerminal.markProcessSettled();
      await streamingArtifacts?.close();
      streamUi.stopStatusUpdates();
      endMessageUiOnce();
      return;
    }
    await streamingArtifacts?.close();
    if (result.codexThreadId) {
      ensureMirrorSuppression(preparedPromptText);
    }
    externalTerminal.markProcessSettled();
    if (useInteractiveStreamUi && streamUi.hasStreamingCards && result.codexThreadId) {
      streamUi.pushMetadata(buildCardMetadata());
    }

    if (!deps.isCurrentInteractiveTask(binding.bridgeSessionId, taskId)) {
      shouldRecordHealthEnd = false;
      return;
    }

    const terminalAfterProcess = isRuntimeMirrorTurn
      ? null
      : await externalTerminal.waitAfterProcess();
    if (!taskAbort.signal.aborted && result.hasError) {
      logInteractiveTaskError({
        kind: 'sdk',
        message: result.errorMessage,
        bridgeSessionId: binding.bridgeSessionId,
        channelType: msg.address.channelType,
        chatId: msg.address.chatId,
        codexThreadId: result.codexThreadId || getSessionCodexThreadId(initialSession) || null,
        workingDirectory: getSessionWorkingDirectory(initialSession) || null,
      });
    }
    const staleTaskNotice = buildStaleTaskCompletionNotice(msg.address, binding, {
      listChannelChats: deps.listInteractiveTurnBindings,
      resolveDisplayInfo,
    });
    const finalResponsePlan = buildProcessFinalResponsePlan({
      result,
      terminal: terminalAfterProcess,
      staleTaskNotice,
      aborted: taskAbort.signal.aborted,
      formatErrorCard: (message) => formatStreamingErrorForCard(message, {
        bridgeSessionId: binding.bridgeSessionId,
        codexThreadId: result.codexThreadId || getSessionCodexThreadId(initialSession) || null,
        workingDirectory: getSessionWorkingDirectory(initialSession) || null,
      }),
    });
    if (streamingArtifacts && finalResponsePlan.deliveryResponse) {
      finalResponsePlan.deliveryResponse.attachments = streamingArtifacts.withoutDelivered(
        finalResponsePlan.deliveryResponse.attachments,
      );
    }
    const skipTextDeliveryForExistingCard = !isRuntimeMirrorTurn && streamUi.shouldSkipTextDelivery();
    if (useInteractiveStreamUi && streamUi.hasStreamingCards) {
      sdkStreamEvents.pushFinalCardText(finalResponsePlan.cardText);
    }

    if ((!isRuntimeMirrorTurn || !runtimeMirrorActivated) && finalResponsePlan.deliveryResponse) {
      void enqueueFinalUiWork(
        finalResponsePlan.streamEndStatus,
        finalResponsePlan.cardText,
        finalResponsePlan.deliveryResponse,
        {
          skipText: skipTextDeliveryForExistingCard,
          skipTextWhenCardFinalized: finalResponsePlan.skipTextWhenCardFinalized,
        },
      );
    } else if (useInteractiveStreamUi && streamUi.hasStreamingCards) {
      void enqueueFinalUiWork(finalResponsePlan.streamEndStatus, finalResponsePlan.cardText);
    }

    try {
      deps.persistCodexThreadUpdate(
        binding.bridgeSessionId,
        result.codexThreadId,
        result.hasError,
        result.errorMessage,
      );
    } catch {
      // best effort
    }
    finalOutcome = terminalAfterProcess?.outcome || result.outcome || (result.hasError ? 'failed' : 'completed');
    finalOutcomeDetail = terminalAfterProcess?.detail || (result.hasError
      ? (result.errorMessage?.trim() || undefined)
      : undefined);
  } catch (error) {
    if (taskAbort.signal.reason === BRIDGE_SHUTDOWN_REASON && activeHostedTurnId) {
      detachedFromHostedTurn = true;
      if (activeHostedTurnId) deps.onHostedAcpTurnDetached?.(binding.bridgeSessionId, activeHostedTurnId);
      await syncHostedCardCheckpoint(true);
      shouldRecordHealthEnd = false;
      return;
    }
    const errorMessage = error instanceof Error ? (error.message || String(error)) : String(error);
    finalOutcome = taskAbort.signal.aborted ? 'aborted' : 'failed';
    finalOutcomeDetail = errorMessage;
    if (!taskAbort.signal.aborted) {
      logInteractiveTaskError({
        kind: 'sdk',
        message: errorMessage,
        bridgeSessionId: binding.bridgeSessionId,
        channelType: msg.address.channelType,
        chatId: msg.address.chatId,
        codexThreadId: getSessionCodexThreadId(initialSession) || null,
        workingDirectory: getSessionWorkingDirectory(initialSession) || null,
      });
      const errorCardText = formatStreamingErrorForCard(errorMessage, {
        bridgeSessionId: binding.bridgeSessionId,
        codexThreadId: getSessionCodexThreadId(initialSession) || null,
        workingDirectory: getSessionWorkingDirectory(initialSession) || null,
      });
      if (useInteractiveStreamUi && streamUi.hasStreamingCards) {
        sdkStreamEvents.pushFinalCardText(errorCardText);
        void enqueueFinalUiWork('error', errorCardText);
      } else {
        void enqueueFinalUiWork(
          'error',
          errorCardText,
          {
            text: errorCardText,
            attachments: [],
            questions: [],
            platformMessages: [],
            manualInputs: [],
            hasError: true,
            errorMessage,
            source: 'sdk_result',
          },
          { skipTextWhenCardFinalized: true },
        );
      }
    }
    throw error;
  } finally {
    sdkStreamEvents.dispose();
    if (cardCheckpointTimer) {
      clearInterval(cardCheckpointTimer);
      cardCheckpointTimer = null;
    }
    await streamingArtifacts?.close();
    if (detachedFromHostedTurn) {
      // Leave the streaming card available for reconnection or restart adoption.
      endMessageUiOnce();
      externalTerminal.settleCompletion(false);
    } else if (!suppressEmptyCloudReplay && (useInteractiveStreamUi || (isRuntimeMirrorTurn && streamUi.shouldSkipTextDelivery()))) {
      void enqueueFinalUiWork(
        taskAbort.signal.aborted || finalOutcome === 'aborted'
          ? 'interrupted'
          : finalOutcome === 'completed'
            ? 'completed'
            : 'error',
        '',
      );
    }

    if (!detachedFromHostedTurn && activeHostedTurnId && deps.onHostedAcpTurnAck) {
      const ackTurnId = activeHostedTurnId;
      const ackFn = deps.onHostedAcpTurnAck;
      const pendingDelivery = finalDeliveryCompletion as Promise<boolean> | null;
      if (pendingDelivery) {
        void pendingDelivery.finally(() => {
          void Promise.resolve(ackFn(ackTurnId)).catch(() => {});
        });
      } else {
        void Promise.resolve(ackFn(ackTurnId)).catch(() => {});
      }
    }

    if (taskState.mirrorSuppressionId) {
      if (finalOutcome === 'aborted' || isCursorTranscriptTurn || isZcodeTranscriptTurn) {
        // Cursor and ZCode current IM turns are delivered directly from their
        // transcript-backed provider streams. Keep a grace suppression for a
        // lagging background mirror, but do not wait for a mirror terminal
        // that these direct paths never own.
        deps.abortMirrorSuppression(binding.bridgeSessionId, taskState.mirrorSuppressionId);
      } else {
        deps.settleMirrorSuppression(
          binding.bridgeSessionId,
          taskState.mirrorSuppressionId,
          MIRROR_TERMINAL_AFTER_SDK_TIMEOUT_MS,
        );
      }
      taskState.mirrorSuppressionId = null;
    }
    if (shouldRecordHealthEnd && deps.isCurrentInteractiveTask(binding.bridgeSessionId, taskId)) {
      if (taskAbort.signal.aborted && !externalTerminal.current) {
        finalOutcome = 'aborted';
        finalOutcomeDetail = finalOutcomeDetail || '任务已收到停止请求。';
      }
      deps.recordInteractiveHealthEnd(binding.bridgeSessionId, finalOutcome, finalOutcomeDetail);
    }
    deps.releaseInteractiveTask(binding.bridgeSessionId, taskId);
    deps.releaseBridgeTurn?.(binding.bridgeSessionId, taskId);
    if (isRuntimeMirrorTurn && runtimeMirrorActivated) {
      void deps.reconcileMirrorSubscriptions?.().catch((error) => {
        console.warn('[interactive-turn/runner] Background mirror reconcile failed:', error instanceof Error ? error.message : String(error));
      });
    }
    if (!finalDeliveryCompletion) {
      endMessageUiOnce();
      externalTerminal.settleCompletion(taskState.streamFinalized || !streamUi.hasStreamingCards);
    }
  }
}
