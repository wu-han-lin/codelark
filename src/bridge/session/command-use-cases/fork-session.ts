/**
 * /fork：把当前会话分叉到一个新飞书群，可选择用哪个 Runtime 承接分支。
 *
 * 用法：
 * - /fork                                   打开分叉选择卡，点选目标 Runtime（回复某张卡片后发送则从该卡片分叉）
 * - /fork [新群名]                           同 Runtime 分叉：Codex 走原生 thread 分叉，其它 Runtime 携带历史上下文
 * - /fork <runtime> [新群名]                 以目标 Runtime 分叉，例如 `/fork claude 排查分支`
 * - /fork -r|--runtime <target> [新群名] [--limit N] [-- 首条指令]
 *     target：codex|claude|agy|cursor|doubao|kimi|zcode|acp <id>|<已注册 ACP ID>
 *
 * 路由规则：源与目标都是 Codex 时克隆 Codex 原生 thread；其余组合提取源会话历史并落盘归档，
 * 在新群目标 Runtime 新会话的首轮自动注入上下文（与 /handoff 共用同一套提取与注入实现）。
 * 无论哪条路径，新群都会邀请原群的非机器人成员、继承工作目录与会话配置，并转发分叉点及之前最近 10 条飞书消息。
 *
 * 内部参数（由选择卡回调携带，用户一般无需手写）：
 * - --at <messageId>      分叉边界卡片（包含该消息）
 * - --before <messageId>  转发锚点（不包含该消息，通常是触发选择卡的 /fork 命令本身）
 */

import type { BaseChannelAdapter, CreatedGroupChat } from '../../../channels/contracts.js';
import { deliverBridgeNotice } from '../../../channels/delivery/feedback.js';
import type {
  BridgeSession,
  BridgeStore,
  ChannelChat,
  InboundMessage,
  OutboundCardActionButton,
  OutboundRichCard,
  RuntimeAgent,
} from '../../../domain/index.js';
import { getSessionAcpAgentId, getSessionCodexThreadId, getSessionWorkingDirectory } from '../../../domain/session-runtime.js';
import { listRegisteredAcpAgents } from '../../../runtime/acp/registry.js';
import {
  readCardForkCheckpoint,
  readLatestCompletedCardForkCheckpoint,
  saveCardForkCheckpoint,
  type CardForkCheckpoint,
} from '../../../storage/card-fork-checkpoints.js';
import { forkCodexThreadAtCheckpoint, remapCodexForkSignatures } from '../../../runtime/codex/fork-thread.js';
import { codexLocalAppServerEndpoint } from '../../../runtime/codex/app-server-local.js';
import { buildCommandCallbackData } from '../../command/callbacks.js';
import { buildCommandFields } from '../../command/presentation.js';
import { createRuntimeSessionForChat, scheduleMirrorSubscriptionsBestEffort } from '../../command/runtime-session.js';
import * as router from '../channel-router.js';
import {
  DEFAULT_HANDOFF_INLINE_MESSAGES,
  extractSessionHandoffTranscriptAsync,
  formatRuntimeDisplayName,
  prepareCrossRuntimeHandoff,
  probeSessionHandoffSource,
} from '../cross-runtime-handoff.js';
import { inheritSessionConfiguration } from './inherit-session-configuration.js';
import { validateNewSessionName } from './args.js';
import {
  BUILTIN_HANDOFF_RUNTIMES,
  consumeNextWord,
  parseHandoffInlineLimit,
  resolveHandoffTarget,
} from './runtime-target-args.js';
import type { SessionCommandDeps, SessionCommandResult } from './types.js';
import { resolveEffectiveRuntimeProvider } from '../support.js';

/** 飞书建群单次最多邀请 50 位用户（含群主）。 */
const MAX_FORK_GROUP_INVITEES = 50;
const FORK_HISTORY_PRECEDING_LIMIT = 10;

export interface ForkTarget {
  runtime: RuntimeAgent;
  acpAgentId?: string;
  acpAgentName?: string;
}

export type ParsedForkCommand =
  | { kind: 'picker' }
  | { kind: 'invalid'; message: string }
  | {
      kind: 'execute';
      target?: ForkTarget;
      name?: string;
      atMessageId?: string;
      beforeMessageId?: string;
      maxInlineMessages?: number;
      initialPrompt?: string;
    };

/** 同一张选择卡上的同一目标在创建中或已创建后不再重复建群（防止连点）。 */
const forkPickerInFlight = new Set<string>();
const forkPickerCompleted = new Map<string, string>();

export function _testOnlyResetForkPickerGuards(): void {
  forkPickerInFlight.clear();
  forkPickerCompleted.clear();
}

function isRuntimeKeyword(token: string): boolean {
  const lower = token.toLowerCase();
  return lower === 'acp' || (BUILTIN_HANDOFF_RUNTIMES as readonly string[]).includes(lower);
}

function targetCommandToken(target: ForkTarget): string {
  return target.runtime === 'acp' && target.acpAgentId ? `acp ${target.acpAgentId}` : target.runtime;
}

function sameTarget(a: ForkTarget, b: ForkTarget): boolean {
  return a.runtime === b.runtime && (a.runtime !== 'acp' || a.acpAgentId === b.acpAgentId);
}

export function parseForkCommandArgs(rawArgs: string): ParsedForkCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'picker' };
  let cursor = trimmed;
  let target: ForkTarget | undefined;
  let atMessageId: string | undefined;
  let beforeMessageId: string | undefined;
  let maxInlineMessages: number | undefined;
  let initialPrompt: string | undefined;
  const nameParts: string[] = [];
  let first = true;

  const setTarget = (token: string, rest: string): { ok: true; rest: string } | { ok: false; message: string } => {
    if (target) return { ok: false, message: '只能指定一个目标 Runtime。' };
    const resolved = resolveHandoffTarget(token, rest);
    if (!resolved.ok) return resolved;
    target = {
      runtime: resolved.targetRuntime,
      ...(resolved.targetAcpAgentId ? { acpAgentId: resolved.targetAcpAgentId } : {}),
      ...(resolved.targetAcpAgentName ? { acpAgentName: resolved.targetAcpAgentName } : {}),
    };
    return { ok: true, rest: resolved.rest };
  };

  while (true) {
    const next = consumeNextWord(cursor);
    if (!next) break;
    const flag = next.quoted ? '' : next.token;
    if (flag === '--') {
      initialPrompt = next.rest.trim() || undefined;
      break;
    }
    if (flag === '-r' || flag === '--runtime' || flag === '--to') {
      const value = consumeNextWord(next.rest);
      if (!value) return { kind: 'invalid', message: '`' + flag + '` 后需要指定目标 Runtime，例如 `/fork -r claude`。' };
      const applied = setTarget(value.token, value.rest);
      if (!applied.ok) return { kind: 'invalid', message: applied.message };
      cursor = applied.rest;
      first = false;
      continue;
    }
    const inlineTarget = /^--(?:runtime|to)=(.+)$/u.exec(flag);
    if (inlineTarget) {
      const applied = setTarget(inlineTarget[1]!, next.rest);
      if (!applied.ok) return { kind: 'invalid', message: applied.message };
      cursor = applied.rest;
      first = false;
      continue;
    }
    if (flag === '--at' || flag === '--before') {
      const value = consumeNextWord(next.rest);
      if (!value || !value.token.trim()) return { kind: 'invalid', message: '`' + flag + '` 后需要消息 ID。' };
      if (flag === '--at') atMessageId = value.token.trim();
      else beforeMessageId = value.token.trim();
      cursor = value.rest;
      first = false;
      continue;
    }
    if (flag === '--limit' || flag === '-n' || flag.startsWith('--limit=')) {
      const value = flag.startsWith('--limit=') ? { token: flag.slice('--limit='.length), rest: next.rest } : consumeNextWord(next.rest);
      const parsed = parseHandoffInlineLimit(value?.token);
      if (!parsed.ok) return { kind: 'invalid', message: parsed.message };
      maxInlineMessages = parsed.value;
      cursor = value!.rest;
      first = false;
      continue;
    }
    if (first && flag && isRuntimeKeyword(flag)) {
      const applied = setTarget(flag, next.rest);
      if (!applied.ok) return { kind: 'invalid', message: applied.message };
      cursor = applied.rest;
      first = false;
      continue;
    }
    nameParts.push(next.token);
    cursor = next.rest;
    first = false;
  }

  const name = nameParts.join(' ').trim();
  return {
    kind: 'execute',
    ...(target ? { target } : {}),
    ...(name ? { name } : {}),
    ...(atMessageId ? { atMessageId } : {}),
    ...(beforeMessageId ? { beforeMessageId } : {}),
    ...(maxInlineMessages !== undefined ? { maxInlineMessages } : {}),
    ...(initialPrompt ? { initialPrompt } : {}),
  };
}

function sessionRuntimeTarget(session: BridgeSession, binding: ChannelChat | null): ForkTarget {
  const runtime = resolveEffectiveRuntimeProvider(session, binding).runtime;
  const acpAgentId = runtime === 'acp' ? getSessionAcpAgentId(session) : undefined;
  return { runtime, ...(acpAgentId ? { acpAgentId } : {}) };
}

function chatLink(adapter: BaseChannelAdapter, chatId: string): string {
  return adapter.buildChatOpenLink?.(chatId)
    || `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`;
}

function stripRuntimeSuffix(name: string): string {
  return name.replace(/\s+\((?:Claude Code|Kimi Code|Cursor Agent|ZCode|Doubao|Antigravity|ACP[^)]*|Codex)\)$/u, '');
}

/**
 * 计算新群邀请名单：操作者优先，其余为原群非机器人成员（飞书成员接口本身不返回机器人）。
 * 读取失败不阻断分叉，但会在回复里明确说明只邀请了操作者。
 */
async function resolveForkInvitees(adapter: BaseChannelAdapter, msg: InboundMessage, operatorUserId: string): Promise<{
  userIds: string[];
  note?: string;
}> {
  if (msg.address.chatKind !== 'group' || !adapter.listChatMemberUserIds) return { userIds: [operatorUserId] };
  let members: string[];
  try {
    members = await adapter.listChatMemberUserIds(msg.address.chatId);
  } catch (error) {
    return {
      userIds: [operatorUserId],
      note: `读取原群成员失败（${error instanceof Error ? error.message : String(error)}），新群仅邀请了你。`,
    };
  }
  const unique = Array.from(new Set([operatorUserId, ...members.map((id) => id.trim()).filter(Boolean)]));
  if (unique.length <= MAX_FORK_GROUP_INVITEES) return { userIds: unique };
  return {
    userIds: unique.slice(0, MAX_FORK_GROUP_INVITEES),
    note: `原群共 ${unique.length} 位成员，飞书建群单次最多邀请 ${MAX_FORK_GROUP_INVITEES} 位，其余成员请手动拉入。`,
  };
}

interface ForkHistoryAnchor {
  messageId: string;
  inclusive: boolean;
}

async function listForkHistoryIds(adapter: BaseChannelAdapter, chatId: string, anchor: ForkHistoryAnchor | null): Promise<string[]> {
  if (!anchor || !adapter.listChatMessageIdsThrough || !adapter.forwardChatMessage) return [];
  const ids = await adapter.listChatMessageIdsThrough(chatId, anchor.messageId, FORK_HISTORY_PRECEDING_LIMIT);
  if (anchor.inclusive) return ids;
  return ids.filter((id) => id !== anchor.messageId).slice(-FORK_HISTORY_PRECEDING_LIMIT);
}

function pickerGuardKey(msg: InboundMessage, target: ForkTarget): string | null {
  if (!msg.callbackData || !msg.callbackMessageId) return null;
  return `${msg.address.channelType}:${msg.address.chatId}:${msg.callbackMessageId}:${targetCommandToken(target)}`;
}

async function withPickerGuard(
  msg: InboundMessage,
  target: ForkTarget,
  run: () => Promise<{ result: SessionCommandResult; link?: string }>,
): Promise<SessionCommandResult> {
  const key = pickerGuardKey(msg, target);
  if (!key) return (await run()).result;
  const completedLink = forkPickerCompleted.get(key);
  if (completedLink) {
    return { response: `这张选择卡已用 ${formatRuntimeDisplayName(target.runtime, target.acpAgentId)} 创建过分支群：[打开分支群](${completedLink})。如需再分叉一次，请重新发送 \`/fork\`。` };
  }
  if (forkPickerInFlight.has(key)) {
    return { response: '该分支群正在创建中，请勿重复点击。' };
  }
  forkPickerInFlight.add(key);
  try {
    const { result, link } = await run();
    if (link) forkPickerCompleted.set(key, link);
    return result;
  } finally {
    forkPickerInFlight.delete(key);
  }
}

function buildForkPickerCard(options: {
  adapter: BaseChannelAdapter;
  msg: InboundMessage;
  store: BridgeStore;
  sourceSession: BridgeSession;
  sourceBinding: ChannelChat | null;
  probeBinding: ChannelChat;
  atMessageId?: string;
  beforeMessageId?: string;
  scopeSessionId?: string;
}): SessionCommandResult {
  const { sourceSession } = options;
  const source = sessionRuntimeTarget(sourceSession, options.sourceBinding);
  const sourceLabel = formatRuntimeDisplayName(source.runtime, source.acpAgentId);
  const probe = probeSessionHandoffSource({ session: sourceSession, binding: options.probeBinding, store: options.store });
  const anchorArgs = options.atMessageId
    ? ` --at ${options.atMessageId}`
    : options.beforeMessageId ? ` --before ${options.beforeMessageId}` : '';
  const targets: Array<{ target: ForkTarget; label: string }> = [{ target: source, label: sourceLabel }];
  for (const runtime of BUILTIN_HANDOFF_RUNTIMES) {
    if (runtime === source.runtime) continue;
    targets.push({ target: { runtime }, label: formatRuntimeDisplayName(runtime) });
  }
  for (const agent of listRegisteredAcpAgents({ includeDisabled: false })) {
    if (source.runtime === 'acp' && source.acpAgentId === agent.id) continue;
    targets.push({ target: { runtime: 'acp', acpAgentId: agent.id, acpAgentName: agent.name }, label: `ACP · ${agent.name || agent.id}` });
  }
  const buttons: OutboundCardActionButton[] = targets.map(({ target, label }, index) => ({
    text: index === 0
      ? (source.runtime === 'codex' ? 'Codex · 原生分叉' : `${label} · 同 Runtime`)
      : `→ ${label}`,
    ...(index === 0 ? { type: 'primary' as const } : {}),
    callbackData: buildCommandCallbackData(`/fork -r ${targetCommandToken(target)}${anchorArgs}`, options.scopeSessionId),
  }));
  const rows: OutboundCardActionButton[][] = [];
  for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
  const boundary = options.atMessageId
    ? '所回复的卡片（含）之前的历史'
    : source.runtime === 'codex' ? '最近一张已完成的回复卡片' : '当前完整对话历史';
  const fields: Array<[string, string]> = [
    ['当前 Runtime', sourceLabel],
    ['分叉点', boundary],
    ['可携带历史', probe.hasHistory ? probe.detail : '暂无可提取历史'],
    ['工作目录', getSessionWorkingDirectory(sourceSession) || '-'],
  ];
  const richCard: OutboundRichCard = {
    title: '分叉到新群',
    subtitle: '选择用哪个 Runtime 承接分支，原群会话保持不变',
    template: 'blue',
    sections: [
      { fields },
      { title: '选择目标 Runtime', actions: rows },
    ],
    footer: [
      'Codex → Codex 克隆原生 thread；其它组合提取历史并在新群首轮自动注入上下文，完整历史同时落盘归档。',
      '新群会邀请原群成员、沿用工作目录与会话配置，并转发分叉点及之前最近 10 条消息。分支不回退或复制工作目录中的文件。',
      '也可直接发送 `/fork <runtime> [新群名]` 或 `/fork -r <runtime> [新群名] [-- 首条指令]`。',
    ],
  };
  const response = buildCommandFields('分叉到新群', fields, [
    '用法：`/fork <codex|claude|agy|cursor|doubao|kimi|zcode|acp-id> [新群名]`，或 `/fork -r <runtime> [新群名] [-- 首条指令]`。',
  ], true);
  return { response, richCard };
}

export async function handleForkSessionCommand(options: {
  adapter: BaseChannelAdapter;
  msg: InboundMessage;
  args: string;
  commandBinding: ChannelChat | null;
  store: BridgeStore;
  deps?: SessionCommandDeps;
  forkThread?: typeof forkCodexThreadAtCheckpoint;
  remapSignatures?: typeof remapCodexForkSignatures;
}): Promise<SessionCommandResult> {
  const { adapter, msg, store } = options;
  if (adapter.provider !== 'feishu' || !adapter.createGroupChat || !adapter.listChatMessageIdsThrough
    || !adapter.forwardChatMessage || msg.address.cloudDocument) {
    return { response: '`/fork` 目前仅支持飞书聊天。' };
  }
  const operatorUserId = msg.address.userId;
  if (!operatorUserId) return { response: '无法确定操作者，未创建分支群。' };
  const parsed = parseForkCommandArgs(options.args);
  if (parsed.kind === 'invalid') return { response: parsed.message };

  const currentSession = options.commandBinding ? store.getSession(options.commandBinding.bridgeSessionId) : null;
  const atMessageId = (parsed.kind === 'execute' ? parsed.atMessageId : undefined) || msg.replyToMessageId;
  const explicitCheckpoint = atMessageId
    ? readCardForkCheckpoint(msg.address.channelType, msg.address.chatId, atMessageId)
    : null;
  const sourceSession = explicitCheckpoint ? store.getSession(explicitCheckpoint.sessionId) : currentSession;
  if (!sourceSession) {
    return { response: explicitCheckpoint ? '该卡片的原会话已不存在，未创建空白分支。' : '当前聊天尚未绑定会话，无法分叉。' };
  }
  const sourceBinding = options.commandBinding?.bridgeSessionId === sourceSession.id ? options.commandBinding : null;
  const probeBinding = sourceBinding || options.commandBinding || router.resolve(msg.address);
  const commandBeforeId = !msg.callbackData && msg.messageId ? msg.messageId : undefined;

  if (parsed.kind === 'picker') {
    return buildForkPickerCard({
      adapter, msg, store, sourceSession, sourceBinding, probeBinding,
      ...(atMessageId ? { atMessageId } : commandBeforeId ? { beforeMessageId: commandBeforeId } : {}),
      scopeSessionId: currentSession?.id,
    });
  }

  const source = sessionRuntimeTarget(sourceSession, sourceBinding);
  const target = parsed.target || source;
  return withPickerGuard(msg, target, async () => {
    if (source.runtime === 'codex' && target.runtime === 'codex') {
      return forkCodexNatively({
        ...options, operatorUserId, sourceSession, sourceBinding, explicitCheckpoint, atMessageId,
        name: parsed.name,
      });
    }
    return forkSessionWithTranscript({
      adapter, msg, store, deps: options.deps, operatorUserId,
      sourceSession, sourceBinding, extractionBinding: probeBinding, source, target,
      groupName: parsed.name,
      atMessageId,
      beforeMessageId: parsed.beforeMessageId || commandBeforeId,
      maxInlineMessages: parsed.maxInlineMessages,
      initialPrompt: parsed.initialPrompt,
    });
  });
}

async function forkCodexNatively(options: {
  adapter: BaseChannelAdapter;
  msg: InboundMessage;
  store: BridgeStore;
  operatorUserId: string;
  sourceSession: BridgeSession;
  sourceBinding: ChannelChat | null;
  explicitCheckpoint: CardForkCheckpoint | null;
  atMessageId?: string;
  name?: string;
  forkThread?: typeof forkCodexThreadAtCheckpoint;
  remapSignatures?: typeof remapCodexForkSignatures;
}): Promise<{ result: SessionCommandResult; link?: string }> {
  const { adapter, msg, store, sourceSession, sourceBinding } = options;
  const respond = (response: string) => ({ result: { response } });
  const checkpoint = options.atMessageId
    ? options.explicitCheckpoint
    : readLatestCompletedCardForkCheckpoint(msg.address.channelType, msg.address.chatId,
      sourceSession.id, getSessionCodexThreadId(sourceSession) || '');
  if (!checkpoint) {
    return respond(options.atMessageId
      ? '该消息没有可用的历史边界。请回复本版本生成且已结束或已续接的对话卡片；运行中的卡片、旧卡片和超长记录的中间分页暂不支持分叉。'
      : '当前会话尚无可用的已完成卡片。请等待一轮回复完成；升级前的卡片请使用“回复”后发送 `/fork [新群名]`。');
  }
  const endpoint = sourceSession.runtime?.codex?.appServerEndpoint;
  if (endpoint && endpoint !== codexLocalAppServerEndpoint()) {
    return respond('此会话使用外部 Codex app-server，暂不支持本地原生历史分叉；可改用 `/fork -r claude` 等跨 Runtime 分叉。');
  }
  const workDir = getSessionWorkingDirectory(sourceSession);
  if (!workDir) return respond('原会话缺少工作目录，未创建分支。');
  const validated = validateNewSessionName(options.name || `${sourceSession.name || 'Codex'} fork`);
  if (!validated.ok) return respond(validated.message);
  let historyMessageIds: string[];
  try {
    historyMessageIds = await listForkHistoryIds(adapter, msg.address.chatId, { messageId: checkpoint.messageId, inclusive: true });
  } catch (error) {
    return respond(`读取待转发历史失败，未创建分支：${error instanceof Error ? error.message : String(error)}`);
  }
  let fork: { threadId: string };
  try {
    fork = await (options.forkThread || forkCodexThreadAtCheckpoint)({
      threadId: checkpoint.threadId, signature: checkpoint.signature, workingDirectory: workDir,
    });
  } catch (error) {
    return respond(`分叉历史失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const invitees = await resolveForkInvitees(adapter, msg, options.operatorUserId);
  let group: CreatedGroupChat;
  try {
    group = await adapter.createGroupChat!({ name: validated.name, ownerUserId: options.operatorUserId, userIds: invitees.userIds });
  } catch (error) {
    return respond(`已创建 Codex 分支 ${fork.threadId}，但建群失败：${error instanceof Error ? error.message : String(error)}。原会话未改变。`);
  }
  const address = { ...msg.address, chatId: group.chatId, chatKind: 'group' as const,
    displayName: group.name || validated.name, feishuTopic: undefined, cloudDocument: undefined };
  let binding: ChannelChat;
  try {
    binding = router.createBinding(address, workDir, group.name || validated.name);
    binding = inheritSessionConfiguration({ store, sourceSession, sourceBinding, newBinding: binding, workDir });
    store.updateSessionCodexThreadId(binding.bridgeSessionId, fork.threadId);
    // Native mirroring starts after inheritance; the original Feishu messages are forwarded below.
    store.updateSession(binding.bridgeSessionId, { mirror_last_event_at: new Date().toISOString() });
  } catch (error) {
    return respond(`分支群 ${group.chatId} 与 Codex thread ${fork.threadId} 已创建，但绑定失败：${error instanceof Error ? error.message : String(error)}。请修复绑定后继续，原会话未改变。`);
  }
  const link = chatLink(adapter, group.chatId);
  let forwarded = 0;
  try {
    const checkpoints = new Map(historyMessageIds.map(id => [id,
      readCardForkCheckpoint(msg.address.channelType, msg.address.chatId, id)]));
    const inherited = [...checkpoints.values()].filter(c => c?.threadId === checkpoint.threadId && c.sessionId === checkpoint.sessionId);
    const signatures = (options.remapSignatures || remapCodexForkSignatures)(checkpoint.threadId, fork.threadId,
      inherited.map(c => c!.signature));
    for (const sourceMessageId of historyMessageIds) {
      const messageId = await adapter.forwardChatMessage!(sourceMessageId, group.chatId);
      forwarded++;
      const original = checkpoints.get(sourceMessageId);
      if (original?.threadId === checkpoint.threadId && original.sessionId === checkpoint.sessionId) {
        saveCardForkCheckpoint({ ...original, chatId: group.chatId, messageId,
          sessionId: binding.bridgeSessionId, threadId: fork.threadId, signature: signatures.get(original.signature)! });
      }
    }
  } catch (error) {
    return { link, result: { response: `分支已创建：[打开分支群](${link})。Agent 历史已继承，但飞书历史转发未完成（${forwarded}/${historyMessageIds.length} 条）：${error instanceof Error ? error.message : String(error)}。原会话未改变，请勿重复 /fork 创建新群。` } };
  }
  return {
    link,
    result: {
      response: [
        `已创建分支「${group.name || validated.name}」：[打开分支群](${link})。`,
        '',
        `Agent 已继承到所选卡片为止的完整对话历史（Codex 原生分叉）。新群仅转发该卡片及之前最近 10 条消息，本次共 ${forwarded} 条。工作目录和会话配置沿用原会话，原会话继续保留。`,
        ...(invitees.note ? ['', invitees.note] : []),
      ].join('\n'),
      afterDelivery: async () => {
        const notice = await deliverBridgeNotice(adapter, address,
          `已从「${sourceSession.name || 'Codex'}」创建分支，可在本群继续对话。\n\n分支仅复制对话历史，不回退或复制工作目录中的文件。`,
          { sessionId: binding.bridgeSessionId });
        if (!notice.ok) throw new Error(notice.error || '分支群通知发送失败');
        await adapter.notifyGroupChatCreated?.(address, group);
      },
    },
  };
}

/**
 * 通过提取历史上下文分叉到新群（跨 Runtime，或非 Codex 的同 Runtime 分叉）。
 * 同时被 `/handoff <target> --new` 复用，保证两条入口的新群体验一致。
 */
export async function forkSessionWithTranscript(options: {
  adapter: BaseChannelAdapter;
  msg: InboundMessage;
  store: BridgeStore;
  deps?: SessionCommandDeps;
  operatorUserId: string;
  sourceSession: BridgeSession;
  sourceBinding: ChannelChat | null;
  /** 用于解析原生会话 ID 的绑定；源会话不再绑定当前群时退回当前群绑定。 */
  extractionBinding: ChannelChat;
  source: ForkTarget;
  target: ForkTarget;
  groupName?: string;
  atMessageId?: string;
  beforeMessageId?: string;
  maxInlineMessages?: number;
  initialPrompt?: string;
}): Promise<{ result: SessionCommandResult; link?: string }> {
  const { adapter, msg, store, sourceSession, source, target } = options;
  const respond = (response: string) => ({ result: { response } });
  if (adapter.provider !== 'feishu' || !adapter.createGroupChat || msg.address.cloudDocument) {
    return respond('当前通道不支持新建群聊分叉；请改用 `/handoff <target>` 在当前聊天直接续接。');
  }
  const sourceLabel = formatRuntimeDisplayName(source.runtime, source.acpAgentId);
  const targetLabel = formatRuntimeDisplayName(target.runtime, target.acpAgentId || target.acpAgentName);
  const crossRuntime = !sameTarget(source, target);

  // 分叉边界：Codex 用卡片 checkpoint 截断历史；其它 Runtime 暂无卡片级 checkpoint，携带完整历史并明确告知。
  let checkpointSignature: string | undefined;
  let anchor: ForkHistoryAnchor | null = null;
  let boundaryNote: string | undefined;
  if (source.runtime === 'codex') {
    const checkpoint = options.atMessageId
      ? readCardForkCheckpoint(msg.address.channelType, msg.address.chatId, options.atMessageId)
      : readLatestCompletedCardForkCheckpoint(msg.address.channelType, msg.address.chatId,
        sourceSession.id, getSessionCodexThreadId(sourceSession) || '');
    if (options.atMessageId && (!checkpoint || checkpoint.sessionId !== sourceSession.id)) {
      return respond('该消息没有可用的历史边界。请回复本版本生成且已结束或已续接的对话卡片，或直接发送 `/fork` 从最近已完成的回复分叉。');
    }
    if (checkpoint && checkpoint.sessionId === sourceSession.id) {
      checkpointSignature = checkpoint.signature;
      anchor = { messageId: checkpoint.messageId, inclusive: true };
    }
  } else if (options.atMessageId) {
    anchor = { messageId: options.atMessageId, inclusive: true };
    boundaryNote = `${sourceLabel} 暂不支持按卡片截断 Agent 历史，已携带完整对话历史；飞书消息仍按所选卡片转发。`;
  }
  if (!anchor && options.beforeMessageId) anchor = { messageId: options.beforeMessageId, inclusive: false };

  let transcript;
  try {
    transcript = await extractSessionHandoffTranscriptAsync({
      session: sourceSession,
      binding: options.extractionBinding,
      store,
      ...(checkpointSignature ? { checkpointSignature } : {}),
    });
  } catch (error) {
    return respond(`提取源会话上下文失败，未创建分支：${error instanceof Error ? error.message : String(error)}`);
  }
  if (transcript.messages.length === 0) {
    return respond(`当前 ${sourceLabel} 会话还没有可提取的对话历史，未创建分支。如需空白会话请使用 \`/new\`。`);
  }

  let historyMessageIds: string[];
  try {
    historyMessageIds = await listForkHistoryIds(adapter, msg.address.chatId, anchor);
  } catch (error) {
    return respond(`读取待转发历史失败，未创建分支：${error instanceof Error ? error.message : String(error)}`);
  }

  const baseName = stripRuntimeSuffix(sourceSession.name || sourceLabel);
  const validated = validateNewSessionName(options.groupName || (crossRuntime ? `${baseName} → ${targetLabel}` : `${baseName} fork`));
  if (!validated.ok) return respond(validated.message);

  const invitees = await resolveForkInvitees(adapter, msg, options.operatorUserId);
  let group: CreatedGroupChat;
  try {
    group = await adapter.createGroupChat({ name: validated.name, ownerUserId: options.operatorUserId, userIds: invitees.userIds });
  } catch (error) {
    return respond(`创建分支群失败：${error instanceof Error ? error.message : String(error)}。原会话未改变。`);
  }
  const groupName = group.name || validated.name;
  const newAddress = { ...msg.address, chatId: group.chatId, chatKind: 'group' as const,
    displayName: groupName, feishuTopic: undefined, cloudDocument: undefined };
  const link = chatLink(adapter, group.chatId);

  let handoff: ReturnType<typeof prepareCrossRuntimeHandoff>;
  let newBinding: ChannelChat;
  try {
    const targetSession = createRuntimeSessionForChat({
      store,
      runtime: target.runtime,
      baseSession: sourceSession,
      chatId: group.chatId,
      binding: options.sourceBinding,
      acpAgentId: target.acpAgentId,
      acpAgentName: target.acpAgentName,
    });
    store.updateSession(targetSession.id, { name: groupName }, { touch: false });
    newBinding = store.upsertChannelChat({
      ...newAddress,
      bridgeSessionId: targetSession.id,
      runtimeBridgeSessionIds: target.runtime === 'acp' && target.acpAgentId
        ? { acpAgents: { [target.acpAgentId]: targetSession.id } }
        : { [target.runtime]: targetSession.id },
    });
    handoff = prepareCrossRuntimeHandoff({
      transcript,
      targetSessionId: targetSession.id,
      targetRuntime: target.runtime,
      targetAcpAgentId: target.acpAgentId,
      maxInlineMessages: options.maxInlineMessages ?? DEFAULT_HANDOFF_INLINE_MESSAGES,
    });
  } catch (error) {
    return { link, result: { response: `分支群已创建：[打开分支群](${link})，但绑定或上下文落盘失败：${error instanceof Error ? error.message : String(error)}。原会话未改变，请勿重复 /fork。` } };
  }
  if (options.deps) scheduleMirrorSubscriptionsBestEffort(options.deps, `fork ${target.runtime}`);

  let forwarded = 0;
  let forwardError: string | undefined;
  for (const sourceMessageId of historyMessageIds) {
    try {
      await adapter.forwardChatMessage!(sourceMessageId, group.chatId);
      forwarded++;
    } catch (error) {
      forwardError = error instanceof Error ? error.message : String(error);
      break;
    }
  }

  const direction = crossRuntime ? `${sourceLabel} → ${targetLabel}` : `${sourceLabel}（同 Runtime，携带历史上下文）`;
  const lines = [
    `已创建分支群「${groupName}」：[打开分支群](${link})`,
    '',
    `- 分叉方向：${direction}`,
    `- 携带历史：共 ${handoff.totalMessageCount} 条（首轮内联 ${handoff.includedMessageCount} 条，来源：${transcript.sourceLabel}${transcript.truncatedToCheckpoint ? '，已截断到所选卡片' : ''}）`,
    `- 工作目录：\`${getSessionWorkingDirectory(sourceSession) || '-'}\``,
    forwardError
      ? `- 飞书历史转发未完成（${forwarded}/${historyMessageIds.length} 条）：${forwardError}。Agent 上下文已就绪，请勿重复 /fork。`
      : historyMessageIds.length > 0 ? `- 已转发分叉点及之前最近 ${forwarded} 条飞书消息。` : '- 未转发飞书历史消息（缺少可定位的分叉锚点）。',
    options.initialPrompt
      ? '- 已在新群自动投递首条指令并附带上下文，原群会话保持不变。'
      : '- 原群会话保持不变。在新群发送第一条消息时会自动附带上下文（可先用 `/model`、`/reasoning` 或 `/mode` 调整参数）。',
    ...(boundaryNote ? [`- ${boundaryNote}`] : []),
    ...(invitees.note ? [`- ${invitees.note}`] : []),
  ];
  const postDeliveryUserMessages = options.initialPrompt
    ? [{ address: newAddress, text: options.initialPrompt, messageId: `manual:fork:${handoff.id}` }]
    : undefined;
  return {
    link,
    result: {
      response: lines.join('\n'),
      afterDelivery: async () => {
        const notice = await deliverBridgeNotice(
          adapter,
          newAddress,
          [
            crossRuntime
              ? `已从「${sourceSession.name || sourceLabel}」跨 Runtime 续接到 ${targetLabel}，可在本群继续对话。`
              : `已从「${sourceSession.name || sourceLabel}」分叉到新的 ${targetLabel} 会话，可在本群继续对话。`,
            `- 历史上下文：共 ${handoff.totalMessageCount} 条（首轮消息自动附带最近 ${handoff.includedMessageCount} 条，完整归档在 \`${handoff.archivePath}\`）。`,
            options.initialPrompt
              ? '- 正在使用首条指令启动分支对话…'
              : '- 直接发送你的下一条需求即可继续；如需调整模型或思考级别，可先发送 `/model` 或 `/current`。',
            '- 分支仅携带对话历史，不回退或复制工作目录中的文件。',
          ].join('\n'),
          { sessionId: newBinding.bridgeSessionId },
        );
        if (!notice.ok) throw new Error(notice.error || '分支群通知发送失败');
        await adapter.notifyGroupChatCreated?.(newAddress, group);
      },
      ...(postDeliveryUserMessages ? { postDeliveryUserMessages } : {}),
    },
  };
}
