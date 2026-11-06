import { prepareTextAttachmentPrompt } from '../local-attachments.js';
import { readInputReceipt } from '../../shared/accepted-input.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { BridgeMirrorRecord, LLMProvider, StreamChatParams } from '../contracts.js';
import { sseEvent } from '../sse.js';
import { tmuxCore } from '../../bridge/tmux/core.js';
import {
  assertRuntimeTmuxInputOwner,
  mutateRuntimeTmuxSession,
  withRuntimeTmuxInputOwner,
  inspectRuntimeTmuxInput,
  sendRuntimeTmuxInput,
  transitionRuntimeTmuxInputState,
} from '../../bridge/tmux/input-state-machine.js';
import { detectRuntimeTmuxPaneDead } from '../../bridge/tmux/runtime.js';
import {
  buildShellSnapshotLaunchArgs,
  ensureShellSnapshot,
  resolveDefaultUserShell,
  type CodexUserShell,
} from '../codex/shell-snapshot.js';
import {
  findCursorSessionFileById,
  getCursorTranscriptCandidates,
  listCursorSessionFileSummaries,
  parseCursorTranscriptRecords,
  type CursorSessionFileSummary,
} from './session-index.js';

const DEFAULT_POLL_INTERVAL_MS = 500;
const DEFAULT_INPUT_READY_TIMEOUT_MS = 180_000;
const INPUT_READY_PROGRESS_INTERVAL_MS = 10_000;
const INPUT_SUBMISSION_RETRY_INTERVAL_MS = 1_000;
const INPUT_SUBMISSION_CONFIRMATION_GRACE_MS = 300;
const DEFAULT_SESSION_FILE_TIMEOUT_MS = 30_000;
const DEFAULT_OUTPUT_IDLE_TIMEOUT_MS = 120_000;

class CursorInputReadinessTimeoutError extends Error {}
class CursorInputSubmissionTimeoutError extends Error {}
class CursorObservationTimeoutError extends Error {}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function positiveIntEnv(name: string, fallback: number, minimum: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= minimum ? Math.floor(value) : fallback;
}

function debugKeepsTmuxAlive(): boolean {
  return /^(?:1|true|yes|on)$/i.test((process.env.CODELARK_DEBUG || '').trim());
}

export function resolveCursorCliExecutable(): string {
  const configured = process.env.CURSOR_AGENT_EXECUTABLE || process.env.CODELARK_CURSOR_EXECUTABLE;
  if (configured?.trim()) return configured.trim();
  const localAgent = path.join(os.homedir(), '.local', 'bin', 'agent');
  return fs.existsSync(localAgent) ? localAgent : 'agent';
}

export function cursorTmuxSessionName(bridgeSessionId: string): string {
  return `clk-cursor-${bridgeSessionId}`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function commandPreview(command: string, args: string[]): string {
  return [command, ...args].map(shellQuote).join(' ');
}

function definedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function cursorCommandEnvironmentPrefix(env: NodeJS.ProcessEnv): string {
  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];
  const proxies = proxyKeys.some((key) => env[key] !== undefined || env[key.toLowerCase()] !== undefined)
    ? proxyKeys.flatMap((key) => [
      [key, env[key] ?? env[key.toLowerCase()] ?? ''],
      [key.toLowerCase(), env[key.toLowerCase()] ?? env[key] ?? ''],
    ])
    : [];
  // A long-lived tmux server may retain an obsolete proxy. Pass both spellings,
  // including empty values, so native Cursor uses this Bridge's network settings.
  const values = [
    ['NODE_OPTIONS', env.NODE_OPTIONS],
    ['CURSOR_CONFIG_DIR', env.CURSOR_CONFIG_DIR],
    ['CURSOR_DATA_DIR', env.CURSOR_DATA_DIR],
    ['CURSOR_API_KEY', env.CURSOR_API_KEY],
    ['CURSOR_AUTH_TOKEN', env.CURSOR_AUTH_TOKEN],
  ].filter((entry): entry is [string, string] => Boolean(entry[1]));
  const assignments = [...values, ...proxies]
    .map(([key, value]) => `${key}=${shellQuote(value)}`);
  // The Bridge itself may run inside tmux. Clear the parent client's markers
  // before starting Cursor; otherwise Cursor treats its managed pane as a
  // nested interactive client and can exit while the pane is being mounted.
  const detachedTmux = 'env -u TMUX -u TMUX_PANE';
  return `${detachedTmux}${assignments.length > 0 ? ` ${assignments.join(' ')}` : ''} `;
}

export function buildCursorTmuxLaunchCommand(
  executable: string,
  args: string[],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    shell?: CodexUserShell;
  } = {},
): string | string[] {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  if (platform !== 'win32') {
    return `${cursorCommandEnvironmentPrefix(env)}${commandPreview(executable, args)}`;
  }
  const shell = options.shell || resolveDefaultUserShell({ platform });
  const snapshot = ensureShellSnapshot(definedEnvironment(env), shell);
  return buildShellSnapshotLaunchArgs(executable, args, snapshot, { platform });
}

function normalizeScreen(screen: string): string {
  return screen
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

export function cursorAuthenticationScreenError(screen: string): string | null {
  const normalized = normalizeScreen(screen);
  if (/Press any key to log in/i.test(normalized)) {
    return 'Cursor Agent is not authenticated. Run `agent login` in a terminal first.';
  }
  if (/Authentication required/i.test(normalized)) {
    return 'Cursor Agent authentication is required. Run `agent login` or configure CURSOR_API_KEY.';
  }
  return null;
}

export function isCursorInputReadyScreen(screen: string): boolean {
  const normalized = normalizeScreen(screen);
  if (cursorAuthenticationScreenError(normalized)) return false;
  // Restored messages and shell output may contain prompt-like arrows. Wait
  // for the empty editor or its placeholder immediately above the footer.
  return normalized.split('\n').map(line => line.trim()).filter(Boolean).slice(-6)
    .some(line => /^[>›❯→]\s*(?:(?:Plan, search, build anything|Add a follow-up|Ask anything)[.!]?)?\s*(?:ctrl\+c\s+to\s+stop)?$/iu.test(line));
}

export function isCursorInputDraftScreen(screen: string): boolean {
  const normalized = normalizeScreen(screen);
  const promptLines = normalized.split('\n').filter((line) => /^\s*[>›❯→]\s*/u.test(line));
  const promptText = promptLines.at(-1)
    ?.replace(/^\s*[>›❯→]\s*/u, '')
    .replace(/\s{2,}ctrl\+c\s+to\s+stop\s*$/i, '')
    .trim() || '';
  if (!promptText) return false;
  return !/^(?:Plan, search, build anything|Add a follow-up|Ask anything)[.!]?$/i.test(promptText);
}

export function isCursorRunningScreen(screen: string): boolean {
  const normalized = normalizeScreen(screen);
  return /ctrl\+c\s+to\s+stop/i.test(normalized)
    || /^\s*[\u2800-\u28ff]+\s+(?:Working|Thinking|Running)\b/imu.test(normalized);
}

function assertCursorPaneAlive(screen: string): void {
  const authenticationError = cursorAuthenticationScreenError(screen);
  if (authenticationError) throw new Error(authenticationError);
  const paneDead = detectRuntimeTmuxPaneDead(screen);
  if (!paneDead) return;
  const status = paneDead.status === undefined ? '' : ` (exit ${paneDead.status})`;
  throw new Error(`Cursor Agent exited before becoming ready${status}.`);
}

export function withCursorReasoningEffort(model: string, effort?: string): string {
  const normalizedEffort = effort?.trim();
  if (!normalizedEffort) return model;
  const parameterized = /^(.*)\[([^\]]*)\]$/.exec(model.trim());
  if (!parameterized) return `${model}[effort=${normalizedEffort}]`;
  const parameters = parameterized[2]
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .filter((entry) => entry.split('=', 1)[0]?.trim().toLowerCase() !== 'effort');
  parameters.push(`effort=${normalizedEffort}`);
  return `${parameterized[1]}[${parameters.join(',')}]`;
}

export function buildCursorArgs(params: StreamChatParams): string[] {
  const args: string[] = [];
  if (params.cursorSessionId) args.push('--resume', params.cursorSessionId);
  if (params.model) args.push('--model', withCursorReasoningEffort(params.model, params.cursorReasoningEffort));
  if (params.cursorForce) args.push('--force');
  args.push('--trust');
  return args;
}

async function launchCursorTmuxSession(sessionName: string, params: StreamChatParams): Promise<void> {
  const executable = resolveCursorCliExecutable();
  const args = buildCursorArgs(params);
  const command = buildCursorTmuxLaunchCommand(executable, args);
  console.log('[cursor-tmux] Cursor TUI start:', {
    bridge_session_id: params.sessionId,
    tmux_session: sessionName,
    command,
    cwd: params.workingDirectory || null,
    resume_session_id: params.cursorSessionId || null,
    debug_keep_tmux: debugKeepsTmuxAlive(),
  });
  transitionRuntimeTmuxInputState('cursor', sessionName, 'starting_tmux', 'starting Cursor tmux session');
  await mutateRuntimeTmuxSession('cursor', sessionName, () => tmuxCore.ensureDetachedSession({
    name: sessionName,
    cwd: params.workingDirectory,
    command,
    recreate: true,
  }));
}

async function waitForCursorInputReady(
  sessionName: string,
  targetPane: string,
  onProgress?: (elapsedMs: number) => void,
): Promise<void> {
  const timeoutMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_INPUT_READY_TIMEOUT_MS',
    DEFAULT_INPUT_READY_TIMEOUT_MS,
    1_000,
  );
  const pollIntervalMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_POLL_INTERVAL_MS',
    DEFAULT_POLL_INTERVAL_MS,
    50,
  );
  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let lastScreen = '';
  let readySince: number | undefined;
  while (Date.now() - startedAt <= timeoutMs) {
    const capture = await tmuxCore.capturePane(targetPane, 160);
    lastScreen = capture.screen;
    assertCursorPaneAlive(lastScreen);
    const now = Date.now();
    if (isCursorInputReadyScreen(lastScreen)) {
      // Resumed history can paint the editor before the TUI finishes mounting it.
      readySince ??= now;
      if (now - readySince >= Math.min(1_000, timeoutMs / 2)) return;
    } else {
      readySince = undefined;
    }
    if (onProgress && now - lastProgressAt >= INPUT_READY_PROGRESS_INTERVAL_MS) {
      lastProgressAt = now;
      onProgress(now - startedAt);
    }
    await sleep(pollIntervalMs);
  }
  const tail = normalizeScreen(lastScreen)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-6)
    .join(' · ');
  throw new CursorInputReadinessTimeoutError([
    `Cursor Agent 在 ${Math.round(timeoutMs / 1_000)}s 内尚未进入输入界面，首次打开工作区时可能仍在建立索引。`,
    'tmux session 已保留；稍后重新发送消息即可继续，也可以用 `/tmux-screen` 查看当前屏幕。',
    ...(tail ? [`当前屏幕末尾：${tail}`] : []),
  ].join(' '));
}

async function waitForCursorInputSubmitted(
  targetPane: string,
  onProgress?: (elapsedMs: number) => void,
): Promise<void> {
  const timeoutMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_INPUT_READY_TIMEOUT_MS',
    DEFAULT_INPUT_READY_TIMEOUT_MS,
    1_000,
  );
  const pollIntervalMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_POLL_INTERVAL_MS',
    DEFAULT_POLL_INTERVAL_MS,
    50,
  );
  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let lastRetryAt = 0;
  await sleep(INPUT_SUBMISSION_CONFIRMATION_GRACE_MS);
  while (Date.now() - startedAt <= timeoutMs) {
    const capture = await tmuxCore.capturePane(targetPane, 160);
    assertCursorPaneAlive(capture.screen);
    const hasDraft = isCursorInputDraftScreen(capture.screen);
    if (isCursorInputReadyScreen(capture.screen) && !hasDraft) return;
    const now = Date.now();
    if (hasDraft && now - lastRetryAt >= INPUT_SUBMISSION_RETRY_INTERVAL_MS) {
      await tmuxCore.sendActions(targetPane, [{ type: 'key', key: 'Enter' }]);
      lastRetryAt = now;
    }
    if (onProgress && now - lastProgressAt >= INPUT_READY_PROGRESS_INTERVAL_MS) {
      lastProgressAt = now;
      onProgress(now - startedAt);
    }
    await sleep(pollIntervalMs);
  }
  throw new CursorInputSubmissionTimeoutError([
    `Cursor Agent 在 ${Math.round(timeoutMs / 1_000)}s 内仍未接受输入。`,
    '输入保留在编辑框，tmux session 也已保留；可以稍后重新发送，或用 `/tmux-screen` 查看当前屏幕。',
  ].join(' '));
}

function transcriptSize(summary: CursorSessionFileSummary | null | undefined): number {
  if (!summary?.filePath) return 0;
  try {
    return fs.statSync(summary.filePath).size;
  } catch {
    return 0;
  }
}

function latestCursorSession(cwd: string | undefined): CursorSessionFileSummary | null {
  return listCursorSessionFileSummaries(cwd).find((summary) => Boolean(summary.filePath)) || null;
}

export interface CursorTmuxInputSession {
  sessionName: string;
  targetPane: string;
  sessionId?: string;
  cwd?: string;
  sessionFilePath?: string;
  sessionStorePath?: string;
  nextOffset: number;
  existed: boolean;
}

export async function ensureCursorTmuxInputSession(
  params: StreamChatParams,
  options: {
    recreate?: boolean;
    onReadinessProgress?: (elapsedMs: number) => void;
  } = {},
): Promise<CursorTmuxInputSession> {
  const sessionName = cursorTmuxSessionName(params.sessionId);
  const targetPane = `${sessionName}:0.0`;
  const known = params.cursorSessionId
    ? findCursorSessionFileById(params.cursorSessionId, params.workingDirectory)
    : null;
  const inspection = await inspectRuntimeTmuxInput({
    runtime: 'cursor',
    sessionName,
    hasSession: () => tmuxCore.hasSession(sessionName),
  });
  const launched = !inspection.exists || options.recreate === true;
  if (launched) await launchCursorTmuxSession(sessionName, params);
  if (launched || inspection.needsReadiness) {
    await tmuxCore.ensureExtendedKeys?.();
    await waitForCursorInputReady(sessionName, targetPane, options.onReadinessProgress);
  }
  const discovered = known || (!params.cursorSessionId && !launched ? latestCursorSession(params.workingDirectory) : null);
  transitionRuntimeTmuxInputState(
    'cursor',
    sessionName,
    'running',
    launched ? 'Cursor tmux process is ready for input' : 'existing Cursor tmux process is reusable',
  );
  return {
    sessionName,
    targetPane,
    ...(discovered?.sessionId ? { sessionId: discovered.sessionId } : {}),
    ...(discovered?.cwd || params.workingDirectory ? { cwd: discovered?.cwd || params.workingDirectory } : {}),
    ...(discovered?.filePath ? { sessionFilePath: discovered.filePath } : {}),
    ...(discovered?.storePath ? { sessionStorePath: discovered.storePath } : {}),
    nextOffset: transcriptSize(discovered),
    existed: inspection.exists,
  };
}

export async function restartCursorTmuxInputSession(params: StreamChatParams): Promise<CursorTmuxInputSession> {
  return withRuntimeTmuxInputOwner('cursor', cursorTmuxSessionName(params.sessionId),
    () => ensureCursorTmuxInputSession(params, { recreate: true }), { restart: true });
}

export interface CursorTurnContext {
  sessionName: string;
  sessionId?: string;
  cwd?: string;
  sessionFilePath?: string;
  sessionStorePath?: string;
  nextOffset: number;
  trailingText: string;
  nextTurnId: string | null;
  nextSpecialCallIds: string[];
  emittedSignatures: Set<string>;
  emittedToolStarts: Set<string>;
  /** Desktop hooks expose Cursor's real tool ID before transcript rows assign a synthetic one. */
  liveHookToolIdsByFingerprint?: Map<string, string[]>;
  transcriptToolIdsByFingerprint?: Map<string, string[]>;
  transcriptToolIdAliases?: Map<string, string>;
  liveHookToolIdAliases?: Map<string, string>;
  terminalSeen: boolean;
}

export function cursorToolFingerprint(name: string, input: unknown): string {
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const key of ['command', 'path', 'file_path', 'query', 'url']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) {
        return JSON.stringify([name, key, value]);
      }
    }
  }
  try {
    return JSON.stringify([name, input ?? {}]);
  } catch {
    return JSON.stringify([name, String(input)]);
  }
}

export function enqueueCursorRecord(
  controller: ReadableStreamDefaultController<string>,
  context: CursorTurnContext,
  record: BridgeMirrorRecord,
): void {
  if (context.emittedSignatures.has(record.signature)) return;
  context.emittedSignatures.add(record.signature);
  if (record.type === 'message' && record.role === 'assistant' && record.content) {
    controller.enqueue(sseEvent(record.replacementKey ? 'text_snapshot' : 'text', record.content));
    return;
  }
  if (record.type === 'reasoning' && record.content) {
    if (record.reasoningKind === 'summary') {
      controller.enqueue(sseEvent('history_item', {
        type: 'markdown',
        role: 'thinking',
        variant: 'thinking_summary',
        content: record.content,
      }));
      return;
    }
    if (record.reasoningKind === 'history') {
      controller.enqueue(sseEvent('history_item', {
        type: 'markdown',
        role: 'thinking',
        content: record.content,
      }));
      return;
    }
    controller.enqueue(sseEvent('status', { reasoning: record.content }));
    return;
  }
  if (record.type === 'tool_started') {
    const id = record.toolId || record.signature;
    const fingerprint = cursorToolFingerprint(record.toolName || 'tool', record.toolInput || {});
    const hookIds = context.liveHookToolIdsByFingerprint?.get(fingerprint);
    const hookId = hookIds?.shift();
    if (hookIds && hookIds.length === 0) context.liveHookToolIdsByFingerprint?.delete(fingerprint);
    if (hookId) {
      context.transcriptToolIdAliases?.set(id, hookId);
      context.emittedToolStarts.add(id);
      return;
    }
    if (context.emittedToolStarts.has(id)) return;
    context.emittedToolStarts.add(id);
    const transcriptIds = context.transcriptToolIdsByFingerprint?.get(fingerprint) || [];
    transcriptIds.push(id);
    context.transcriptToolIdsByFingerprint?.set(fingerprint, transcriptIds);
    controller.enqueue(sseEvent('tool_use', {
      id,
      name: record.toolName || 'tool',
      input: record.toolInput || {},
    }));
    return;
  }
  if (record.type === 'tool_finished') {
    const transcriptId = record.toolId || record.signature;
    const id = context.transcriptToolIdAliases?.get(transcriptId) || transcriptId;
    if (!context.emittedToolStarts.has(id)) {
      context.emittedToolStarts.add(id);
      controller.enqueue(sseEvent('tool_use', { id, name: record.toolName || 'tool', input: {} }));
    }
    controller.enqueue(sseEvent('tool_result', {
      tool_use_id: id,
      content: record.showToolOutput ? record.content : record.content || 'Done',
      is_error: record.isError === true,
      ...(record.showToolOutput ? { show_output: true } : {}),
    }));
    return;
  }
  if (record.type === 'task_complete') {
    context.terminalSeen = true;
    controller.enqueue(sseEvent('result', {
      ...(context.sessionId ? { session_id: context.sessionId } : {}),
      ...(context.cwd ? { cwd: context.cwd } : {}),
    }));
    return;
  }
  if (record.type === 'task_aborted') {
    context.terminalSeen = true;
    controller.enqueue(sseEvent('error', record.content || 'Cursor Agent task aborted.'));
  }
}

async function waitForCursorTranscript(
  context: CursorTurnContext,
  baselineSessionIds: Set<string>,
  targetPane: string,
): Promise<void> {
  const timeoutMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_SESSION_FILE_TIMEOUT_MS',
    DEFAULT_SESSION_FILE_TIMEOUT_MS,
    1_000,
  );
  const pollIntervalMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_POLL_INTERVAL_MS',
    DEFAULT_POLL_INTERVAL_MS,
    50,
  );
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    if (context.sessionId && context.cwd) {
      const filePath = getCursorTranscriptCandidates(context.sessionId, context.cwd)
        .find((candidate) => fs.existsSync(candidate));
      if (filePath) {
        context.sessionFilePath = filePath;
        return;
      }
    }
    const summary = context.sessionId
      ? context.cwd ? null : findCursorSessionFileById(context.sessionId)
      : listCursorSessionFileSummaries(context.cwd)
        .find((candidate) => Boolean(candidate.filePath) && !baselineSessionIds.has(candidate.sessionId));
    if (summary?.filePath) {
      context.sessionId = summary.sessionId;
      context.cwd = summary.cwd || context.cwd;
      context.sessionFilePath = summary.filePath;
      context.sessionStorePath = summary.storePath;
      return;
    }
    const capture = await tmuxCore.capturePane(targetPane, 160);
    assertCursorPaneAlive(capture.screen);
    await sleep(pollIntervalMs);
  }
  throw new Error('Timed out waiting for Cursor Agent to create its transcript JSONL.');
}

async function pollCursorTranscript(
  controller: ReadableStreamDefaultController<string>,
  context: CursorTurnContext,
  targetPane: string,
  abortSignal: AbortSignal | undefined,
  prompt: string,
  baselineUserSignatures: Set<string>,
): Promise<void> {
  const pollIntervalMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_POLL_INTERVAL_MS',
    DEFAULT_POLL_INTERVAL_MS,
    50,
  );
  const idleTimeoutMs = positiveIntEnv(
    'CODELARK_CURSOR_TMUX_OUTPUT_IDLE_TIMEOUT_MS',
    DEFAULT_OUTPUT_IDLE_TIMEOUT_MS,
    1_000,
  );
  let lastActivityAt = Date.now();
  let lastSnapshot = '';
  let finalTextSeen = false;
  let idleFinalSince = 0;
  const receiptId = readInputReceipt(prompt).messageId;
  while (!context.terminalSeen) {
    assertRuntimeTmuxInputOwner('cursor', context.sessionName);
    if (abortSignal?.aborted) throw new Error('Cursor Agent request was aborted.');
    if (!context.sessionFilePath) throw new Error('Cursor transcript path was not resolved.');
    let snapshot: string;
    try {
      snapshot = fs.readFileSync(context.sessionFilePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Atomic transcript replacement can briefly remove the file.
      await sleep(pollIntervalMs);
      continue;
    }
    if (snapshot !== lastSnapshot) {
      lastSnapshot = snapshot;
      finalTextSeen = false;
      const records = parseCursorTranscriptRecords(snapshot, context.sessionStorePath);
      // Cursor rewrites the entire file, including old turns and their terminal
      // rows. A byte offset cannot identify this request after a rewrite.
      const start = records.findIndex(record => record.role === 'user'
        && !baselineUserSignatures.has(record.signature)
        && (receiptId ? record.content.includes(`message_id="${receiptId}"`) : record.content.includes(prompt.trim())));
      if (start >= 0) {
        for (const record of records.slice(start)) {
          const fresh = !context.emittedSignatures.has(record.signature);
          enqueueCursorRecord(controller, context, record);
          if (fresh) lastActivityAt = Date.now();
          if (context.terminalSeen) break;
        }
        // Recent CLI versions omit turn_ended. Only a standalone assistant
        // text row can be paired with a stable, idle native input editor.
        const lines = snapshot.trimEnd().split('\n');
        const lastLine = lines.at(-1);
        let row: { role?: string; message?: { content?: Array<{ type?: string }> } } | undefined;
        try { row = lastLine ? JSON.parse(lastLine) : undefined; } catch { /* Snapshot may end with a partial row. */ }
        const blocks = row?.message?.content;
        finalTextSeen = records.at(-1)?.role === 'assistant'
          && row?.role === 'assistant' && Boolean(blocks?.length)
          && blocks!.every(block => block.type === 'text');
      }
    }
    if (context.terminalSeen) break;
    const existence = await tmuxCore.hasSession(context.sessionName);
    if (!existence.exists) throw new Error('Cursor Agent exited before writing a terminal turn event.');
    if (finalTextSeen) {
      const capture = await tmuxCore.capturePane(targetPane, 40);
      assertCursorPaneAlive(capture.screen);
      const idle = isCursorInputReadyScreen(capture.screen)
        && !isCursorInputDraftScreen(capture.screen) && !isCursorRunningScreen(capture.screen);
      if (!idle) idleFinalSince = 0;
      else if (!idleFinalSince) idleFinalSince = Date.now();
      else if (Date.now() - idleFinalSince >= 1_000) {
        enqueueCursorRecord(controller, context, {
          signature: `cursor:idle-final:${context.sessionId}`, type: 'task_complete', content: '', timestamp: '',
        });
        break;
      }
    } else idleFinalSince = 0;
    if (Date.now() - lastActivityAt > idleTimeoutMs) {
      const capture = await tmuxCore.capturePane(targetPane, 160);
      assertCursorPaneAlive(capture.screen);
      if (isCursorRunningScreen(capture.screen) || idleFinalSince) {
        lastActivityAt = Date.now();
        controller.enqueue(sseEvent('status', { reasoning: 'Cursor 仍在运行，等待新的执行记录。' }));
      } else {
        throw new CursorObservationTimeoutError(`Cursor Agent produced no transcript activity for ${idleTimeoutMs}ms. 原生 tmux 已保留，可用 /tmux-screen 检查。`);
      }
    }
    await sleep(pollIntervalMs);
  }
}

export function streamCursorTmuxTui(params: StreamChatParams): ReadableStream<string> {
  return new ReadableStream<string>({
    start(controller) {
      const sessionName = cursorTmuxSessionName(params.sessionId);
      void withRuntimeTmuxInputOwner('cursor', sessionName, async () => {
        const targetPane = `${sessionName}:0.0`;
        const baselineSessionIds = new Set(
          listCursorSessionFileSummaries(params.workingDirectory).map((summary) => summary.sessionId),
        );
        const context: CursorTurnContext = {
          sessionName,
          sessionId: params.cursorSessionId,
          cwd: params.workingDirectory,
          nextOffset: 0,
          trailingText: '',
          nextTurnId: null,
          nextSpecialCallIds: [],
          emittedSignatures: new Set(),
          emittedToolStarts: new Set(),
          terminalSeen: false,
        };
        let failed = false;
        let preserveTmuxAfterFailure = false;
        try {
          controller.enqueue(sseEvent('status', {
            reasoning: params.cursorSessionId
              ? '正在确认 Cursor tmux 和当前 Cursor chat。'
              : '正在初始化 Cursor tmux 和 Cursor chat；首次打开工作区时可能需要先建立索引。',
          }));
          const prepared = await ensureCursorTmuxInputSession(params, {
            onReadinessProgress: (elapsedMs) => {
              controller.enqueue(sseEvent('status', {
                reasoning: `Cursor Agent 正在准备工作区；首次打开时通常会建立索引，已等待 ${Math.floor(elapsedMs / 1_000)}s。`,
              }));
            },
          });
          context.sessionId = prepared.sessionId;
          context.cwd = prepared.cwd;
          context.sessionFilePath = prepared.sessionFilePath;
          context.sessionStorePath = prepared.sessionStorePath;
          context.nextOffset = prepared.nextOffset;
          const baselineUserSignatures = new Set(context.sessionFilePath
            ? parseCursorTranscriptRecords(fs.readFileSync(context.sessionFilePath, 'utf8'))
              .filter(record => record.role === 'user').map(record => record.signature)
            : []);
          const prompt = prepareTextAttachmentPrompt(params);
          if (context.sessionId) {
            controller.enqueue(sseEvent('status', {
              session_id: context.sessionId,
              ...(context.cwd ? { cwd: context.cwd } : {}),
            }));
          }
          await sendRuntimeTmuxInput({
            runtime: 'cursor',
            sessionName,
            send: async () => {
              const result = await tmuxCore.injectPromptIntoPane(targetPane, prompt, { pasteWholePrompt: true });
              await waitForCursorInputSubmitted(targetPane, (elapsedMs) => {
                controller.enqueue(sseEvent('status', {
                  reasoning: `输入已写入 Cursor；工作区索引可能仍在进行，正在确认提交，已等待 ${Math.floor(elapsedMs / 1_000)}s。`,
                }));
              });
              return result;
            },
          });
          controller.enqueue(sseEvent('status', {
            reasoning: 'Cursor Agent 已接收消息，正在运行。',
          }));
          if (!context.sessionFilePath) {
            await waitForCursorTranscript(context, baselineSessionIds, targetPane);
            context.nextOffset = 0;
            controller.enqueue(sseEvent('status', {
              session_id: context.sessionId,
              ...(context.cwd ? { cwd: context.cwd } : {}),
            }));
          }
          await pollCursorTranscript(controller, context, targetPane, params.abortController?.signal, prompt, baselineUserSignatures);
          controller.close();
        } catch (error) {
          failed = true;
          preserveTmuxAfterFailure = error instanceof CursorInputReadinessTimeoutError
            || error instanceof CursorInputSubmissionTimeoutError
            || error instanceof CursorObservationTimeoutError;
          const message = error instanceof Error ? error.message : String(error);
          transitionRuntimeTmuxInputState('cursor', sessionName, 'failed', 'Cursor tmux lifecycle failed', { error: message });
          console.error('[cursor-tmux] Error:', error instanceof Error ? error.stack || error.message : error);
          try {
            controller.enqueue(sseEvent('error', message || 'Cursor TUI execution failed.'));
            controller.close();
          } catch {
            // The stream may already be closed by its consumer.
          }
        } finally {
          if (
            failed
            && !preserveTmuxAfterFailure
            && !debugKeepsTmuxAlive()
          ) {
            try {
              await mutateRuntimeTmuxSession('cursor', sessionName,
                () => tmuxCore.killSession(sessionName, { ignoreMissing: true }));
            } catch {
              // Best-effort cleanup; the next lifecycle probes tmux again.
            }
          }
        }
      });
    },
  });
}

export class CursorCliTransport implements LLMProvider {
  streamChat(params: StreamChatParams): ReadableStream<string> {
    return streamCursorTmuxTui(params);
  }
}
