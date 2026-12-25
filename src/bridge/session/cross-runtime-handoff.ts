/**
 * 跨 Runtime 会话续接（Cross-Runtime Session Handoff）核心模块。
 *
 * 负责：
 * 1. 从源会话的原生 transcript（Codex / Claude / Kimi / Cursor / ZCode）或 Bridge 消息存储（Antigravity / Doubao / ACP）
 *    提取完整的 user / assistant 对话记录与关键工具操作摘要；
 * 2. 将完整历史原子落盘为本地 Markdown 归档文件，并按目标通道预算生成精简内联接力包（<codelark_handoff>）；
 * 3. 持久化目标会话的待注入接力状态（pending handoff），供首轮真实消息投递时自动注入并在送达后消费。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import { CODELARK_HOME } from '../../configuration/paths.js';
import type { BridgeMessage, BridgeSession, BridgeStore, ChannelChat, RuntimeAgent } from '../../domain/index.js';
import {
  getSessionActiveRuntime,
  getSessionAcpAgentId,
  getSessionAcpSessionId,
  getSessionAgySessionId,
  getSessionClaudeCwd,
  getSessionClaudeSessionId,
  getSessionCodexTitle,
  getSessionCursorCwd,
  getSessionCursorSessionId,
  getSessionDoubaoSessionId,
  getSessionKimiCwd,
  getSessionKimiSessionId,
  getSessionWorkingDirectory,
  getSessionZcodeCwd,
  getSessionZcodeSessionId,
} from '../../domain/session-runtime.js';
import type { BridgeMirrorRecord } from '../../runtime/contracts.js';
import { readCodexSessionJsonlHistoryStreamByFilePath } from '../../runtime/codex/session-index.js';
import { parseCodexSessionJsonlHistoryText } from '../../runtime/codex/session-index/history-parser.js';
import { readCodexForkPrefix } from '../../runtime/codex/fork-thread.js';
import {
  getClaudeSessionJsonlById,
  listClaudeSessionJsonlSummaries,
  readClaudeSessionMirrorRecordStreamByFilePath,
} from '../../runtime/claude/session-jsonl.js';
import {
  findKimiSessionFileById,
  readKimiSessionMirrorRecordStreamByFilePath,
} from '../../runtime/kimi/session-index.js';
import {
  findCursorSessionFileById,
  readCursorSessionMirrorRecordStreamByFilePath,
} from '../../runtime/cursor/session-index.js';
import {
  findZcodeSessionById,
  readZcodeSessionMessages,
  readZcodeSessionMirrorRecords,
} from '../../runtime/zcode/session-index.js';
import { readInputReceipt } from '../../shared/accepted-input.js';
import { getCodexThreadId } from '../turn/turn-classifier.js';
import { getCodexSessionByThreadIdSafe } from './support.js';

export const DEFAULT_HANDOFF_INLINE_BUDGET_CHARS = 14_000;
export const DEFAULT_HANDOFF_TMUX_BUDGET_CHARS = 6_000;
export const DEFAULT_HANDOFF_INLINE_MESSAGES = 24;
export const MAX_HANDOFF_INLINE_MESSAGES = 80;
export const MIN_HANDOFF_INLINE_MESSAGES = 4;

export interface HandoffMessageEntry {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
}

export interface HandoffToolHint {
  toolName: string;
  summary: string;
}

export interface ExtractedHandoffTranscript {
  sourceRuntime: RuntimeAgent;
  sourceRuntimeLabel: string;
  sourceSessionId: string;
  sourceSessionName?: string;
  sourceNativeId?: string;
  sourceLabel: string;
  workingDirectory: string;
  messages: HandoffMessageEntry[];
  toolHints: HandoffToolHint[];
  priorHandoffArchives: string[];
  truncatedToCheckpoint?: boolean;
}

export interface PendingCrossRuntimeHandoff {
  id: string;
  targetSessionId: string;
  targetRuntime: RuntimeAgent;
  targetAcpAgentId?: string;
  sourceSessionId: string;
  sourceRuntime: RuntimeAgent;
  sourceRuntimeLabel: string;
  sourceNativeId?: string;
  sourceSessionName?: string;
  sourceLabel: string;
  workingDirectory: string;
  totalMessageCount: number;
  includedMessageCount: number;
  archivePath: string;
  inlineContext: string;
  tmuxInlineContext: string;
  createdAt: string;
}

const HANDOFF_TAG_PATTERN = /<codelark_handoff\b([^>]*)>([\s\S]*?)<\/codelark_handoff>/gu;
const FILES_COMMENT_PATTERN = /<!--files:(\[[\s\S]*?\])-->/gu;
const MAX_SINGLE_MESSAGE_CHARS_INLINE = 2_400;
const MAX_SINGLE_MESSAGE_CHARS_TMUX = 1_100;
const MAX_FIRST_USER_ANCHOR_CHARS = 1_200;
const MAX_TOOL_HINTS = 12;
const LARGE_CODEX_JSONL_STREAM_THRESHOLD_BYTES = 2 * 1024 * 1024;

export interface HandoffSourceProbe {
  sourceRuntime: RuntimeAgent;
  sourceRuntimeLabel: string;
  sourceLabel: string;
  hasHistory: boolean;
  detail: string;
}

function activeCodelarkHome(): string {
  return process.env.CODELARK_HOME?.trim() || CODELARK_HOME;
}

function handoffsRootDir(): string {
  return path.join(activeCodelarkHome(), 'data', 'handoffs');
}

function pendingHandoffFilePath(sessionId: string): string {
  const safeId = sessionId.replace(/[^A-Za-z0-9_.-]/gu, '_');
  return path.join(handoffsRootDir(), 'pending', `${safeId}.json`);
}

function handoffArchiveFilePath(handoffId: string): string {
  const safeId = handoffId.replace(/[^A-Za-z0-9_.-]/gu, '_');
  return path.join(handoffsRootDir(), `${safeId}.md`);
}

export function formatRuntimeDisplayName(runtime: RuntimeAgent, acpAgentId?: string): string {
  if (runtime === 'codex') return 'Codex';
  if (runtime === 'claude') return 'Claude Code';
  if (runtime === 'kimi') return 'Kimi Code';
  if (runtime === 'cursor') return 'Cursor Agent';
  if (runtime === 'zcode') return 'ZCode';
  if (runtime === 'doubao') return 'Doubao';
  if (runtime === 'agy') return 'Antigravity';
  return acpAgentId ? `ACP (${acpAgentId})` : 'ACP';
}

function parseTagAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of attrText.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/gu)) {
    if (match[1]) attrs[match[1]] = match[2] || '';
  }
  return attrs;
}

/** 剥离文本中已包含的 <codelark_handoff> 包裹与回执标记，返回纯正文与提取出的旧归档路径。 */
export function stripCrossRuntimeHandoffEnvelope(raw: string): {
  text: string;
  archivePaths: string[];
  metas: Array<Record<string, string>>;
} {
  const archivePaths: string[] = [];
  const metas: Array<Record<string, string>> = [];
  const stripped = raw.replace(HANDOFF_TAG_PATTERN, (_full, attrText: string) => {
    const attrs = parseTagAttributes(attrText || '');
    metas.push(attrs);
    if (attrs.archive?.trim()) archivePaths.push(attrs.archive.trim());
    return '';
  });
  const withoutReceipt = readInputReceipt(stripped).text;
  return {
    text: withoutReceipt.replace(/\n{3,}/gu, '\n\n').trim(),
    archivePaths,
    metas,
  };
}

function normalizeUserTextForHandoff(raw: string): { text: string; archivePaths: string[] } {
  const withoutQueryWrapper = /<user_query>\s*([\s\S]*?)\s*<\/user_query>\s*$/u.exec(raw)?.[1] ?? raw;
  const withoutFilesMeta = withoutQueryWrapper.replace(FILES_COMMENT_PATTERN, (_full, jsonArray: string) => {
    try {
      const files = JSON.parse(jsonArray) as Array<{ name?: unknown }>;
      if (Array.isArray(files) && files.length > 0) {
        const names = files
          .map((item) => (typeof item?.name === 'string' ? item.name.trim() : ''))
          .filter(Boolean);
        if (names.length > 0) return `[附件：${names.join(', ')}]`;
      }
    } catch {
      // ignore malformed metadata comment
    }
    return '';
  });
  const cleaned = stripCrossRuntimeHandoffEnvelope(withoutFilesMeta);
  return { text: cleaned.text, archivePaths: cleaned.archivePaths };
}

function pushDeduplicatedMessage(
  messages: HandoffMessageEntry[],
  role: 'user' | 'assistant',
  rawContent: string,
  archivePaths: Set<string>,
  timestamp?: string,
): void {
  const normalized = role === 'user'
    ? normalizeUserTextForHandoff(rawContent)
    : { text: stripCrossRuntimeHandoffEnvelope(rawContent).text, archivePaths: [] as string[] };
  for (const p of normalized.archivePaths) archivePaths.add(p);
  const content = normalized.text.trim();
  if (!content || content === '(无可展示内容)') return;
  const prev = messages[messages.length - 1];
  if (prev && prev.role === role && prev.content === content) return;
  messages.push({ role, content, ...(timestamp ? { timestamp } : {}) });
}

function compactInlineSummary(raw: string, maxChars = 140): string {
  return raw.replace(/\s+/gu, ' ').trim().slice(0, maxChars);
}

function resolveClaudeSessionFileForHandoff(sessionId: string, cwd: string) {
  return getClaudeSessionJsonlById(sessionId, cwd)
    || listClaudeSessionJsonlSummaries().find((item) => item.sessionId === sessionId)
    || null;
}

function summarizeToolRecord(record: BridgeMirrorRecord): HandoffToolHint | null {
  const toolName = (record.toolName || '').trim();
  if (!toolName) return null;
  const detail = record.toolDetail;
  let detailSummary = '';
  if (detail) {
    if (detail.kind === 'exec_command' && detail.command?.trim()) {
      detailSummary = detail.command.trim();
    } else if (detail.kind === 'patch_apply' && detail.files?.length) {
      detailSummary = detail.files.map((f) => `${f.action} ${f.path}`).join(', ');
    } else if ((detail.kind === 'file_read' || detail.kind === 'file_change') && detail.path?.trim()) {
      detailSummary = detail.path.trim();
    } else if (detail.kind === 'file_search') {
      detailSummary = [detail.query, detail.path].filter(Boolean).join(' @ ').trim();
    }
  }
  if (detailSummary) {
    return { toolName, summary: compactInlineSummary(detailSummary) };
  }
  if (record.toolInput && typeof record.toolInput === 'object') {
    const input = record.toolInput as Record<string, unknown>;
    const candidate = input.command || input.cmd || input.file_path || input.path || input.pattern || input.query;
    if (typeof candidate === 'string' && candidate.trim()) {
      return { toolName, summary: compactInlineSummary(candidate) };
    }
  }
  return null;
}

function extractFromMirrorRecords(
  records: readonly BridgeMirrorRecord[],
): { messages: HandoffMessageEntry[]; toolHints: HandoffToolHint[]; archivePaths: string[] } {
  const messages: HandoffMessageEntry[] = [];
  const indexByReplacementKey = new Map<string, number>();
  const toolHints: HandoffToolHint[] = [];
  const seenTools = new Set<string>();
  const archivePaths = new Set<string>();

  for (const record of records) {
    if (record.type === 'message') {
      const content = (record.role === 'user' ? (record.userPrompt || record.content) : record.content)?.trim() || '';
      if (!content) continue;
      if (record.role === 'user') {
        pushDeduplicatedMessage(messages, 'user', content, archivePaths, record.timestamp);
      } else if (record.role === 'assistant') {
        const replKey = record.replacementKey?.trim();
        if (replKey && indexByReplacementKey.has(replKey)) {
          const cleaned = stripCrossRuntimeHandoffEnvelope(content).text.trim();
          if (cleaned && cleaned !== '(无可展示内容)') {
            const targetIdx = indexByReplacementKey.get(replKey)!;
            messages[targetIdx] = {
              role: 'assistant',
              content: cleaned,
              ...(record.timestamp ? { timestamp: record.timestamp } : {}),
            };
          }
        } else {
          const prevLen = messages.length;
          pushDeduplicatedMessage(messages, 'assistant', content, archivePaths, record.timestamp);
          if (replKey && messages.length > prevLen) {
            indexByReplacementKey.set(replKey, messages.length - 1);
          }
        }
      }
      continue;
    }
    if (record.type === 'tool_finished' || record.type === 'tool_started') {
      const hint = summarizeToolRecord(record);
      if (hint) {
        const key = `${hint.toolName}:${hint.summary}`;
        if (!seenTools.has(key)) {
          seenTools.add(key);
          toolHints.push(hint);
        }
      }
    }
  }

  return {
    messages,
    toolHints: toolHints.slice(-MAX_TOOL_HINTS),
    archivePaths: Array.from(archivePaths),
  };
}

/** 解析 Bridge 消息存储中的结构化 contentBlocks JSON（避免把原始 tool_use / tool_result JSON 拼进上下文）。 */
function parseStoredAssistantContent(rawContent: string): { text: string; toolHints: HandoffToolHint[] } {
  const trimmed = rawContent.trim();
  if (!trimmed.startsWith('[')) {
    return { text: trimmed, toolHints: [] };
  }
  try {
    const blocks = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(blocks) || !blocks.every((item) => item && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string')) {
      return { text: trimmed, toolHints: [] };
    }
    const textParts: string[] = [];
    const toolHints: HandoffToolHint[] = [];
    for (const block of blocks as Array<Record<string, unknown>>) {
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        textParts.push(block.text.trim());
      } else if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.trim()) {
        const input = block.input && typeof block.input === 'object'
          ? block.input as Record<string, unknown>
          : undefined;
        const candidate = input?.command || input?.cmd || input?.file_path || input?.path || input?.pattern || input?.query;
        const summary = typeof candidate === 'string' && candidate.trim()
          ? compactInlineSummary(candidate)
          : block.name.trim();
        toolHints.push({ toolName: block.name.trim(), summary });
      }
    }
    return { text: textParts.join('\n\n').trim(), toolHints };
  } catch {
    return { text: trimmed, toolHints: [] };
  }
}

function extractFromBridgeMessages(
  stored: readonly BridgeMessage[],
): { messages: HandoffMessageEntry[]; toolHints: HandoffToolHint[]; archivePaths: string[] } {
  const messages: HandoffMessageEntry[] = [];
  const toolHints: HandoffToolHint[] = [];
  const seenTools = new Set<string>();
  const archivePaths = new Set<string>();
  for (const item of stored) {
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    if (item.role === 'assistant') {
      const parsed = parseStoredAssistantContent(item.content || '');
      for (const hint of parsed.toolHints) {
        const key = `${hint.toolName}:${hint.summary}`;
        if (!seenTools.has(key)) {
          seenTools.add(key);
          toolHints.push(hint);
        }
      }
      if (parsed.text) {
        pushDeduplicatedMessage(messages, 'assistant', parsed.text, archivePaths, item.timestamp);
      }
      continue;
    }
    pushDeduplicatedMessage(messages, 'user', item.content || '', archivePaths, item.timestamp);
  }
  return {
    messages,
    toolHints: toolHints.slice(-MAX_TOOL_HINTS),
    archivePaths: Array.from(archivePaths),
  };
}

function isLikelyCodexDialogOrToolLine(line: string): boolean {
  return line.includes('"user_message"')
    || line.includes('"agent_message"')
    || line.includes('"task_complete"')
    || line.includes('"type":"message"')
    || line.includes('"type": "message"')
    || line.includes('"function_call"')
    || line.includes('"custom_tool_call"');
}

function extractFromCodexHistoryEntries(
  entries: ReturnType<typeof parseCodexSessionJsonlHistoryText>,
): { messages: HandoffMessageEntry[]; toolHints: HandoffToolHint[]; archivePaths: string[] } {
  const messages: HandoffMessageEntry[] = [];
  const toolHints: HandoffToolHint[] = [];
  const archiveSet = new Set<string>();
  const seenTools = new Set<string>();
  for (const entry of entries) {
    if (entry.role === 'user') {
      pushDeduplicatedMessage(messages, 'user', entry.content, archiveSet, entry.timestamp);
    } else if (entry.role === 'assistant' || entry.kind === 'event_msg:task_complete') {
      pushDeduplicatedMessage(messages, 'assistant', entry.content, archiveSet, entry.timestamp);
    } else if (entry.role === 'tool' && entry.content.trim()) {
      const firstLine = entry.content.trim().split(/\r?\n/u)[0]?.slice(0, 140) || '';
      if (firstLine && !seenTools.has(firstLine)) {
        seenTools.add(firstLine);
        toolHints.push({ toolName: entry.kind.replace(/^[^:]+:/u, '') || 'tool', summary: firstLine });
      }
    }
  }
  return {
    messages,
    toolHints: toolHints.slice(-MAX_TOOL_HINTS),
    archivePaths: Array.from(archiveSet),
  };
}

/** 异步流式预筛读取超大 Codex JSONL，跳过 item_completed / tool_output / reasoning 等巨型噪音行，防止阻塞主事件循环。 */
async function streamExtractCodexJsonl(
  filePath: string,
): Promise<{ messages: HandoffMessageEntry[]; toolHints: HandoffToolHint[]; archivePaths: string[] }> {
  const keptLines: string[] = [];
  const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 256 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line || !isLikelyCodexDialogOrToolLine(line)) continue;
      if (line.includes('"custom_tool_call_output"') || line.includes('"function_call_output"') || line.includes('"item_completed"')) {
        continue;
      }
      keptLines.push(line);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  const entries = parseCodexSessionJsonlHistoryText(`${keptLines.join('\n')}\n`);
  return extractFromCodexHistoryEntries(entries);
}

/** 轻量探查当前会话是否存在可续接的历史，不读取或解析几十 MB 的原生大文件。 */
export function probeSessionHandoffSource(options: {
  session: BridgeSession;
  binding: ChannelChat;
  store: BridgeStore;
}): HandoffSourceProbe {
  const { session, binding, store } = options;
  const sourceRuntime = getSessionActiveRuntime(session) || 'codex';
  const sourceAcpAgentId = sourceRuntime === 'acp' ? getSessionAcpAgentId(session) : undefined;
  const sourceRuntimeLabel = formatRuntimeDisplayName(sourceRuntime, sourceAcpAgentId);
  const workingDirectory = getSessionWorkingDirectory(session) || process.cwd();
  const sourceNativeId = resolveSessionNativeId(session, binding, sourceRuntime);

  const formatFileStat = (filePath: string, label: string): HandoffSourceProbe | null => {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size === 0) return null;
      const sizeText = stat.size >= 1024 * 1024
        ? `${(stat.size / (1024 * 1024)).toFixed(1)} MB`
        : `${Math.max(1, Math.round(stat.size / 1024))} KB`;
      return {
        sourceRuntime,
        sourceRuntimeLabel,
        sourceLabel: label,
        hasHistory: true,
        detail: `${label}（${sizeText}）`,
      };
    } catch {
      return null;
    }
  };

  if (sourceRuntime === 'codex' && sourceNativeId) {
    const codexSession = getCodexSessionByThreadIdSafe(sourceNativeId, 'handoff probe');
    const probed = codexSession ? formatFileStat(codexSession.filePath, 'Codex 原生 JSONL') : null;
    if (probed) return probed;
  } else if (sourceRuntime === 'claude' && sourceNativeId) {
    const claudeFile = resolveClaudeSessionFileForHandoff(sourceNativeId, getSessionClaudeCwd(session) || workingDirectory);
    const probed = claudeFile ? formatFileStat(claudeFile.filePath, 'Claude Code 原生 JSONL') : null;
    if (probed) return probed;
  } else if (sourceRuntime === 'kimi' && sourceNativeId) {
    const kimiFile = findKimiSessionFileById(sourceNativeId, getSessionKimiCwd(session) || workingDirectory);
    const probed = kimiFile ? formatFileStat(kimiFile.filePath, 'Kimi Code wire JSONL') : null;
    if (probed) return probed;
  } else if (sourceRuntime === 'cursor' && sourceNativeId) {
    const cursorFile = findCursorSessionFileById(sourceNativeId, getSessionCursorCwd(session) || workingDirectory);
    const probed = cursorFile?.filePath ? formatFileStat(cursorFile.filePath, 'Cursor Agent 原生 transcript') : null;
    if (probed) return probed;
  } else if (sourceRuntime === 'zcode' && sourceNativeId) {
    const zcodeFile = findZcodeSessionById(sourceNativeId, getSessionZcodeCwd(session) || workingDirectory, { includeArchived: true });
    const probed = zcodeFile ? formatFileStat(zcodeFile.dbPath, 'ZCode SQLite 会话记录') : null;
    if (probed) return probed;
  }

  const storedCount = store.getMessages(session.id).messages.length;
  return {
    sourceRuntime,
    sourceRuntimeLabel,
    sourceLabel: 'Bridge 持久化消息记录',
    hasHistory: storedCount > 0,
    detail: storedCount > 0 ? `${storedCount} 条（Bridge 持久化消息记录）` : '暂无可提取历史',
  };
}

function resolveSessionNativeId(session: BridgeSession, binding: ChannelChat, runtime: RuntimeAgent): string | undefined {
  if (runtime === 'codex') return getCodexThreadId(session, binding);
  if (runtime === 'claude') return getSessionClaudeSessionId(session);
  if (runtime === 'kimi') return getSessionKimiSessionId(session);
  if (runtime === 'cursor') return getSessionCursorSessionId(session);
  if (runtime === 'zcode') return getSessionZcodeSessionId(session);
  if (runtime === 'doubao') return getSessionDoubaoSessionId(session);
  if (runtime === 'agy') return getSessionAgySessionId(session);
  if (runtime === 'acp') return getSessionAcpSessionId(session);
  return undefined;
}

function isReadableFile(filePath: string | undefined): filePath is string {
  if (!filePath) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 从当前会话提取跨 Runtime 续接所需的对话历史与关键操作线索。
 * 优先读取各 runtime 原生 transcript（保留完整 user + assistant），无原生文本时自动回退到 Bridge 持久化消息。
 */
export function extractSessionHandoffTranscript(options: {
  session: BridgeSession;
  binding: ChannelChat;
  store: BridgeStore;
  checkpointSignature?: string;
}): ExtractedHandoffTranscript {
  const { session, binding, store, checkpointSignature } = options;
  const sourceRuntime = getSessionActiveRuntime(session) || 'codex';
  const sourceAcpAgentId = sourceRuntime === 'acp' ? getSessionAcpAgentId(session) : undefined;
  const sourceRuntimeLabel = formatRuntimeDisplayName(sourceRuntime, sourceAcpAgentId);
  const workingDirectory = getSessionWorkingDirectory(session) || process.cwd();
  const sourceNativeId = resolveSessionNativeId(session, binding, sourceRuntime);

  let messages: HandoffMessageEntry[] = [];
  let toolHints: HandoffToolHint[] = [];
  let priorHandoffArchives: string[] = [];
  let sourceLabel = 'Bridge 会话消息记录';
  let truncatedToCheckpoint = false;

  if (sourceRuntime === 'codex' && sourceNativeId) {
    const codexSession = getCodexSessionByThreadIdSafe(sourceNativeId, 'cross-runtime handoff');
    if (codexSession && isReadableFile(codexSession.filePath)) {
      let entries;
      if (checkpointSignature) {
        const prefix = readCodexForkPrefix(codexSession.filePath, sourceNativeId, checkpointSignature);
        entries = parseCodexSessionJsonlHistoryText(prefix);
        truncatedToCheckpoint = true;
      } else {
        entries = readCodexSessionJsonlHistoryStreamByFilePath(codexSession.filePath);
      }
      const extracted = extractFromCodexHistoryEntries(entries);
      messages = extracted.messages;
      toolHints = extracted.toolHints;
      priorHandoffArchives = extracted.archivePaths;
      sourceLabel = truncatedToCheckpoint ? 'Codex 原生 JSONL（截断至所选卡片）' : 'Codex 原生 JSONL';
    }
  } else if (sourceRuntime === 'claude' && sourceNativeId) {
    const cwd = getSessionClaudeCwd(session) || workingDirectory;
    const claudeFile = resolveClaudeSessionFileForHandoff(sourceNativeId, cwd);
    if (claudeFile && isReadableFile(claudeFile.filePath)) {
      const extracted = extractFromMirrorRecords(readClaudeSessionMirrorRecordStreamByFilePath(claudeFile.filePath));
      messages = extracted.messages;
      toolHints = extracted.toolHints;
      priorHandoffArchives = extracted.archivePaths;
      sourceLabel = 'Claude Code 原生 JSONL';
    }
  } else if (sourceRuntime === 'kimi' && sourceNativeId) {
    const cwd = getSessionKimiCwd(session) || workingDirectory;
    const kimiFile = findKimiSessionFileById(sourceNativeId, cwd);
    if (kimiFile && isReadableFile(kimiFile.filePath)) {
      const extracted = extractFromMirrorRecords(readKimiSessionMirrorRecordStreamByFilePath(kimiFile.filePath));
      messages = extracted.messages;
      toolHints = extracted.toolHints;
      priorHandoffArchives = extracted.archivePaths;
      sourceLabel = 'Kimi Code wire JSONL';
    }
  } else if (sourceRuntime === 'cursor' && sourceNativeId) {
    const cwd = getSessionCursorCwd(session) || workingDirectory;
    const cursorFile = findCursorSessionFileById(sourceNativeId, cwd);
    if (cursorFile && isReadableFile(cursorFile.filePath)) {
      const extracted = extractFromMirrorRecords(
        readCursorSessionMirrorRecordStreamByFilePath(cursorFile.filePath, cursorFile.storePath),
      );
      messages = extracted.messages;
      toolHints = extracted.toolHints;
      priorHandoffArchives = extracted.archivePaths;
      sourceLabel = 'Cursor Agent 原生 transcript';
    }
  } else if (sourceRuntime === 'zcode' && sourceNativeId) {
    const cwd = getSessionZcodeCwd(session) || workingDirectory;
    const zcodeFile = findZcodeSessionById(sourceNativeId, cwd, { includeArchived: true });
    if (zcodeFile && isReadableFile(zcodeFile.dbPath)) {
      const extracted = extractFromMirrorRecords(readZcodeSessionMirrorRecords(zcodeFile.dbPath, zcodeFile.sessionId));
      if (extracted.messages.length > 0) {
        messages = extracted.messages;
        toolHints = extracted.toolHints;
        priorHandoffArchives = extracted.archivePaths;
      } else {
        const direct = readZcodeSessionMessages(zcodeFile.dbPath, zcodeFile.sessionId, 500);
        const fallback = extractFromBridgeMessages(direct);
        messages = fallback.messages;
        priorHandoffArchives = fallback.archivePaths;
      }
      sourceLabel = 'ZCode SQLite 会话记录';
    }
  }

  // Fallback to Bridge stored messages (primary source for agy / doubao / generic acp and fresh sessions)
  if (messages.length === 0) {
    const stored = store.getMessages(session.id).messages;
    const fallback = extractFromBridgeMessages(stored);
    messages = fallback.messages;
    toolHints = fallback.toolHints;
    priorHandoffArchives = fallback.archivePaths;
    sourceLabel = 'Bridge 持久化消息记录';
  }

  return {
    sourceRuntime,
    sourceRuntimeLabel,
    sourceSessionId: session.id,
    sourceSessionName: getSessionCodexTitle(session) || session.name || undefined,
    sourceNativeId,
    sourceLabel,
    workingDirectory,
    messages,
    toolHints,
    priorHandoffArchives,
    ...(truncatedToCheckpoint ? { truncatedToCheckpoint: true } : {}),
  };
}

/** 异步提取跨 Runtime 上下文：对大于 2MB 的 Codex JSONL 自动使用流式预筛读取，避免卡顿事件循环。 */
export async function extractSessionHandoffTranscriptAsync(options: {
  session: BridgeSession;
  binding: ChannelChat;
  store: BridgeStore;
  checkpointSignature?: string;
}): Promise<ExtractedHandoffTranscript> {
  const { session, binding, store, checkpointSignature } = options;
  const sourceRuntime = getSessionActiveRuntime(session) || 'codex';
  if (sourceRuntime === 'codex' && !checkpointSignature) {
    const sourceNativeId = resolveSessionNativeId(session, binding, 'codex');
    if (sourceNativeId) {
      const codexSession = getCodexSessionByThreadIdSafe(sourceNativeId, 'cross-runtime handoff async');
      if (codexSession && isReadableFile(codexSession.filePath)) {
        let sizeBytes = 0;
        try { sizeBytes = fs.statSync(codexSession.filePath).size; } catch {}
        if (sizeBytes >= LARGE_CODEX_JSONL_STREAM_THRESHOLD_BYTES) {
          const workingDirectory = getSessionWorkingDirectory(session) || process.cwd();
          const extracted = await streamExtractCodexJsonl(codexSession.filePath);
          if (extracted.messages.length > 0) {
            return {
              sourceRuntime: 'codex',
              sourceRuntimeLabel: 'Codex',
              sourceSessionId: session.id,
              sourceSessionName: getSessionCodexTitle(session) || session.name || undefined,
              sourceNativeId,
              sourceLabel: 'Codex 原生 JSONL',
              workingDirectory,
              messages: extracted.messages,
              toolHints: extracted.toolHints,
              priorHandoffArchives: extracted.archivePaths,
            };
          }
        }
      }
    }
  }
  return extractSessionHandoffTranscript(options);
}

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n...[内容过长已节选，完整内容见归档文件]...\n';
  const budget = Math.max(80, maxChars - marker.length);
  const headChars = Math.floor(budget * 0.65);
  const tailChars = budget - headChars;
  return `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
}

function renderFullArchiveMarkdown(options: {
  handoffId: string;
  transcript: ExtractedHandoffTranscript;
  targetRuntimeLabel: string;
  createdAt: string;
}): string {
  const { handoffId, transcript, targetRuntimeLabel, createdAt } = options;
  const lines: string[] = [
    `# Cross-Runtime Session Handoff (${transcript.sourceRuntimeLabel} -> ${targetRuntimeLabel})`,
    '',
    `- Handoff ID: \`${handoffId}\``,
    `- Created At: ${createdAt}`,
    `- Source Runtime: ${transcript.sourceRuntimeLabel} (${transcript.sourceRuntime})`,
    `- Source BridgeSession: \`${transcript.sourceSessionId}\``,
    ...(transcript.sourceNativeId ? [`- Source Native Session: \`${transcript.sourceNativeId}\``] : []),
    ...(transcript.sourceSessionName ? [`- Source Title: ${transcript.sourceSessionName}`] : []),
    `- Source Data: ${transcript.sourceLabel}`,
    `- Working Directory: \`${transcript.workingDirectory}\``,
    `- Total Messages: ${transcript.messages.length}`,
  ];
  if (transcript.priorHandoffArchives.length > 0) {
    lines.push(`- Earlier Handoff Archives: ${transcript.priorHandoffArchives.map((p) => `\`${p}\``).join(', ')}`);
  }
  if (transcript.toolHints.length > 0) {
    lines.push('', '## Recent Tool Activity', '');
    for (const hint of transcript.toolHints) {
      lines.push(`- [${hint.toolName}] ${hint.summary}`);
    }
  }
  lines.push('', '## Full Conversation Transcript', '');
  transcript.messages.forEach((msg, index) => {
    const label = msg.role === 'user' ? 'User' : `Assistant (${transcript.sourceRuntimeLabel})`;
    const ts = msg.timestamp ? ` · ${msg.timestamp}` : '';
    lines.push(`### [${index + 1}] ${label}${ts}`, '', msg.content, '');
  });
  return `${lines.join('\n').trim()}\n`;
}

function buildInlineHandoffEnvelope(options: {
  handoffId: string;
  transcript: ExtractedHandoffTranscript;
  targetRuntime: RuntimeAgent;
  targetRuntimeLabel: string;
  archivePath: string;
  maxMessages: number;
  charBudget: number;
  maxSingleMessageChars: number;
  compactLines?: boolean;
}): { envelope: string; includedCount: number } {
  const {
    handoffId,
    transcript,
    targetRuntime,
    targetRuntimeLabel,
    archivePath,
    maxMessages,
    charBudget,
    maxSingleMessageChars,
    compactLines = false,
  } = options;
  const total = transcript.messages.length;
  const attrs = [
    `id="${handoffId}"`,
    `from="${transcript.sourceRuntime}"`,
    `from_label="${transcript.sourceRuntimeLabel.replace(/"/gu, '')}"`,
    `to="${targetRuntime}"`,
    `to_label="${targetRuntimeLabel.replace(/"/gu, '')}"`,
    `messages="${total}"`,
    `archive="${archivePath.replace(/"/gu, '')}"`,
  ].join(' ');

  const headerLines = [
    `你正在通过 CodeLark 跨 Runtime 续接会话：原会话运行在 ${transcript.sourceRuntimeLabel}，现在切换由 ${targetRuntimeLabel} 接力继续处理。`,
    `工作目录：${transcript.workingDirectory}`,
    ...(transcript.sourceNativeId ? [`原会话标识：${transcript.sourceNativeId}`] : []),
    `原对话总消息数：${total} 条（来源：${transcript.sourceLabel}）。`,
    `完整历史归档文件：${archivePath}（如下方节选遗漏了早期细节、完整代码或长输出，请直接读取该文件查阅）。`,
  ];
  if (transcript.priorHandoffArchives.length > 0) {
    headerLines.push(`更早链式接力归档：${transcript.priorHandoffArchives.join(' , ')}`);
  }
  const footerLine = '请基于以上历史上下文直接继续完成用户接下来的请求，无需复述历史，也无需解释交接过程。';

  const toolSectionLines = transcript.toolHints.length > 0
    ? [
        '最近关键工具操作：',
        ...transcript.toolHints.slice(compactLines ? -4 : -6).map((hint) => `- [${hint.toolName}] ${compactInlineSummary(hint.summary, compactLines ? 100 : 140)}`),
      ]
    : [];

  const formatBody = (raw: string, maxChars: number): string => {
    const clipped = truncateHeadTail(raw, maxChars);
    return compactLines ? clipped.replace(/\s*\r?\n\s*/gu, ' / ').trim() : clipped;
  };

  const overhead = headerLines.join('\n').length + toolSectionLines.join('\n').length + footerLine.length + attrs.length + 180;
  let remainingBudget = Math.max(800, charBudget - overhead);

  // Select up to maxMessages from the tail, preserving the first user message anchor
  // whenever earlier turns are omitted by either message count or char budget.
  const tailWindow = transcript.messages.slice(-maxMessages);
  const tailStartIndex = total - tailWindow.length;
  const firstUserIndex = transcript.messages.findIndex((msg) => msg.role === 'user');
  const firstUserAnchorBudget = compactLines ? Math.min(480, MAX_FIRST_USER_ANCHOR_CHARS) : MAX_FIRST_USER_ANCHOR_CHARS;
  const buildAnchorBlock = (): string => {
    if (firstUserIndex < 0) return '';
    const firstUser = transcript.messages[firstUserIndex]!;
    const prefix = `[初始目标 · 第 ${firstUserIndex + 1} 条 User]`;
    const body = formatBody(firstUser.content, firstUserAnchorBudget);
    return compactLines ? `${prefix} ${body}` : `${prefix}\n${body}`;
  };

  const needsCountAnchor = firstUserIndex >= 0 && firstUserIndex < tailStartIndex;
  let anchorBlock = '';
  if (needsCountAnchor) {
    anchorBlock = buildAnchorBlock();
    remainingBudget = Math.max(500, remainingBudget - anchorBlock.length - 40);
  }

  const selectedBlocks: string[] = [];
  let firstSelectedGlobalIndex = total + 1;
  for (let offset = tailWindow.length - 1; offset >= 0; offset -= 1) {
    const item = tailWindow[offset]!;
    const globalIndex = tailStartIndex + offset + 1;
    const roleLabel = item.role === 'user' ? 'User' : `Assistant (${transcript.sourceRuntimeLabel})`;
    const body = formatBody(item.content, maxSingleMessageChars);
    const block = compactLines
      ? `[${globalIndex}/${total} ${roleLabel}] ${body}`
      : `[${globalIndex}/${total} ${roleLabel}]\n${body}`;
    if (selectedBlocks.length > 0 && block.length + 4 > remainingBudget) {
      break;
    }
    selectedBlocks.unshift(block);
    firstSelectedGlobalIndex = globalIndex;
    remainingBudget -= (block.length + 4);
    if (remainingBudget <= 0) break;
  }

  // Also anchor the initial user message if char budget omitted it despite total <= maxMessages.
  if (!anchorBlock && firstUserIndex >= 0 && firstSelectedGlobalIndex > firstUserIndex + 1) {
    anchorBlock = buildAnchorBlock();
  }

  const includedCount = selectedBlocks.length + (anchorBlock ? 1 : 0);
  const omittedCount = Math.max(0, total - includedCount);
  const bodyParts: string[] = [
    ...headerLines,
    ...(toolSectionLines.length > 0 ? ['', ...toolSectionLines] : []),
    '',
    '对话历史节选：',
    ...(anchorBlock ? [anchorBlock] : []),
    ...(omittedCount > 0 ? [`（中间省略 ${omittedCount} 条历史记录，完整内容见归档文件：${archivePath}）`] : []),
    ...selectedBlocks,
    '',
    footerLine,
  ];

  return {
    envelope: `<codelark_handoff ${attrs}>\n${bodyParts.join('\n')}\n</codelark_handoff>`,
    includedCount,
  };
}

function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf-8', mode });
  fs.renameSync(tmpPath, filePath);
}

/** 创建并落盘跨 Runtime 接力归档与目标会话的待注入上下文状态。 */
export function prepareCrossRuntimeHandoff(options: {
  transcript: ExtractedHandoffTranscript;
  targetSessionId: string;
  targetRuntime: RuntimeAgent;
  targetAcpAgentId?: string;
  maxInlineMessages?: number;
}): PendingCrossRuntimeHandoff {
  const createdAt = new Date().toISOString();
  const handoffId = `handoff-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const targetRuntimeLabel = formatRuntimeDisplayName(options.targetRuntime, options.targetAcpAgentId);
  const archivePath = handoffArchiveFilePath(handoffId);

  const archiveMarkdown = renderFullArchiveMarkdown({
    handoffId,
    transcript: options.transcript,
    targetRuntimeLabel,
    createdAt,
  });
  writeFileAtomic(archivePath, archiveMarkdown, 0o600);

  const clampedMaxMessages = Math.max(
    MIN_HANDOFF_INLINE_MESSAGES,
    Math.min(MAX_HANDOFF_INLINE_MESSAGES, options.maxInlineMessages ?? DEFAULT_HANDOFF_INLINE_MESSAGES),
  );
  const standard = buildInlineHandoffEnvelope({
    handoffId,
    transcript: options.transcript,
    targetRuntime: options.targetRuntime,
    targetRuntimeLabel,
    archivePath,
    maxMessages: clampedMaxMessages,
    charBudget: DEFAULT_HANDOFF_INLINE_BUDGET_CHARS,
    maxSingleMessageChars: MAX_SINGLE_MESSAGE_CHARS_INLINE,
  });
  const compactTmux = buildInlineHandoffEnvelope({
    handoffId,
    transcript: options.transcript,
    targetRuntime: options.targetRuntime,
    targetRuntimeLabel,
    archivePath,
    maxMessages: Math.min(clampedMaxMessages, 10),
    charBudget: DEFAULT_HANDOFF_TMUX_BUDGET_CHARS,
    maxSingleMessageChars: MAX_SINGLE_MESSAGE_CHARS_TMUX,
    compactLines: true,
  });

  const pending: PendingCrossRuntimeHandoff = {
    id: handoffId,
    targetSessionId: options.targetSessionId,
    targetRuntime: options.targetRuntime,
    ...(options.targetAcpAgentId ? { targetAcpAgentId: options.targetAcpAgentId } : {}),
    sourceSessionId: options.transcript.sourceSessionId,
    sourceRuntime: options.transcript.sourceRuntime,
    sourceRuntimeLabel: options.transcript.sourceRuntimeLabel,
    ...(options.transcript.sourceNativeId ? { sourceNativeId: options.transcript.sourceNativeId } : {}),
    ...(options.transcript.sourceSessionName ? { sourceSessionName: options.transcript.sourceSessionName } : {}),
    sourceLabel: options.transcript.sourceLabel,
    workingDirectory: options.transcript.workingDirectory,
    totalMessageCount: options.transcript.messages.length,
    includedMessageCount: standard.includedCount,
    archivePath,
    inlineContext: standard.envelope,
    tmuxInlineContext: compactTmux.envelope,
    createdAt,
  };
  savePendingCrossRuntimeHandoff(pending);
  return pending;
}

export function savePendingCrossRuntimeHandoff(handoff: PendingCrossRuntimeHandoff): void {
  writeFileAtomic(pendingHandoffFilePath(handoff.targetSessionId), `${JSON.stringify(handoff, null, 2)}\n`, 0o600);
}

export function readPendingCrossRuntimeHandoff(sessionId: string | null | undefined): PendingCrossRuntimeHandoff | null {
  const normalized = sessionId?.trim();
  if (!normalized) return null;
  const filePath = pendingHandoffFilePath(normalized);
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw) as PendingCrossRuntimeHandoff;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string' || typeof parsed.inlineContext !== 'string') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function consumePendingCrossRuntimeHandoff(sessionId: string | null | undefined, expectedId?: string): boolean {
  const normalized = sessionId?.trim();
  if (!normalized) return false;
  const current = readPendingCrossRuntimeHandoff(normalized);
  if (!current) return false;
  if (expectedId && current.id !== expectedId) return false;
  return clearPendingCrossRuntimeHandoff(normalized);
}

export function clearPendingCrossRuntimeHandoff(sessionId: string | null | undefined): boolean {
  const normalized = sessionId?.trim();
  if (!normalized) return false;
  const filePath = pendingHandoffFilePath(normalized);
  try {
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

