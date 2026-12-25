/**
 * 跨 Runtime 会话续接命令（/handoff 及 /runtime <target> --resume）。
 *
 * 支持：
 * - /handoff                                      打开交互卡片，点选目标 Runtime（本群续接 / 新群分叉）
 * - /handoff <target> [首条指令]                  本群切到目标 Runtime 新会话并携带当前历史上下文
 * - /handoff <target> --new [群名] [-- 首条指令]  新建独立飞书群聊承接目标 Runtime 续接会话
 * - /handoff <target> --limit <N> [首条指令]      自定义内联携带的最近消息条数（4~80，默认 24）
 * - /handoff status                               查看当前会话的待注入上下文状态
 * - /handoff cancel                               取消当前会话尚未注入的跨 Runtime 上下文
 */

import type { BaseChannelAdapter } from '../../../channels/contracts.js';
import { deliverBridgeNotice } from '../../../channels/delivery/feedback.js';
import type {
  BridgeStore,
  ChannelChat,
  InboundMessage,
  OutboundCardActionButton,
  OutboundRichCard,
  RuntimeAgent,
} from '../../../domain/index.js';
import {
  getSessionAcpAgentId,
  getSessionActiveRuntime,
  getSessionWorkingDirectory,
} from '../../../domain/session-runtime.js';
import { getRegisteredAcpAgent, listRegisteredAcpAgents } from '../../../runtime/acp/registry.js';
import { readCardForkCheckpoint } from '../../../storage/card-fork-checkpoints.js';
import { buildCommandCallbackData } from '../../command/callbacks.js';
import { buildCommandFields } from '../../command/presentation.js';
import {
  buildRuntimeSwitchWhileRunningResponse,
  createRuntimeSessionForChat,
  scheduleMirrorSubscriptionsBestEffort,
  sessionHasActiveRuntimeTurn,
} from '../../command/runtime-session.js';
import * as router from '../channel-router.js';
import { validateNewSessionName } from './args.js';
import {
  clearPendingCrossRuntimeHandoff,
  DEFAULT_HANDOFF_INLINE_MESSAGES,
  extractSessionHandoffTranscriptAsync,
  formatRuntimeDisplayName,
  MAX_HANDOFF_INLINE_MESSAGES,
  MIN_HANDOFF_INLINE_MESSAGES,
  prepareCrossRuntimeHandoff,
  probeSessionHandoffSource,
  readPendingCrossRuntimeHandoff,
} from '../cross-runtime-handoff.js';
import type { SessionCommandDeps, SessionCommandResult } from './types.js';

const BUILTIN_RUNTIMES: readonly Exclude<RuntimeAgent, 'acp'>[] = [
  'codex',
  'claude',
  'agy',
  'cursor',
  'doubao',
  'kimi',
  'zcode',
];

export type ParsedHandoffCommand =
  | { kind: 'picker' }
  | { kind: 'status' }
  | { kind: 'cancel' }
  | { kind: 'invalid'; message: string }
  | {
      kind: 'execute';
      targetRuntime: RuntimeAgent;
      targetAcpAgentId?: string;
      targetAcpAgentName?: string;
      createNewGroup: boolean;
      newGroupName?: string;
      maxInlineMessages?: number;
      initialPrompt?: string;
      force?: boolean;
    };

function isBuiltinRuntime(token: string): token is Exclude<RuntimeAgent, 'acp'> {
  return (BUILTIN_RUNTIMES as readonly string[]).includes(token);
}

/**
 * 解析命令行 token，保留双引号/单引号内的空格，并支持 -- 后保留原样多行首条指令。
 */
function consumeNextWord(input: string): { token: string; quoted: boolean; rest: string } | null {
  const trimmedStart = input.replace(/^[ \t]+/u, "");
  if (!trimmedStart) return null;
  const first = trimmedStart[0]!;
  if (first === '"' || first === "'") {
    let end = 1;
    while (end < trimmedStart.length && trimmedStart[end] !== first) {
      end += 1;
    }
    if (end >= trimmedStart.length) {
      return { token: trimmedStart.slice(1), quoted: true, rest: "" };
    }
    return {
      token: trimmedStart.slice(1, end),
      quoted: true,
      rest: trimmedStart.slice(end + 1),
    };
  }
  const match = /^([^\s]+)/u.exec(trimmedStart);
  if (!match) return null;
  return {
    token: match[1]!,
    quoted: false,
    rest: trimmedStart.slice(match[1]!.length),
  };
}

function resolveHandoffTarget(
  firstToken: string,
  restAfterFirst: string,
): {
  ok: true;
  targetRuntime: RuntimeAgent;
  targetAcpAgentId?: string;
  targetAcpAgentName?: string;
  rest: string;
} | { ok: false; message: string } {
  const lower = firstToken.toLowerCase();
  if (isBuiltinRuntime(lower)) {
    return { ok: true, targetRuntime: lower, rest: restAfterFirst };
  }
  if (lower === 'acp') {
    const next = consumeNextWord(restAfterFirst);
    if (!next || next.token.startsWith('--')) {
      const enabled = listRegisteredAcpAgents({ includeDisabled: false });
      if (enabled.length === 1) {
        return {
          ok: true,
          targetRuntime: 'acp',
          targetAcpAgentId: enabled[0]!.id,
          targetAcpAgentName: enabled[0]!.name,
          rest: restAfterFirst,
        };
      }
      return {
        ok: false,
        message: enabled.length > 0
          ? "请指定目标 ACP 框架 ID：" + enabled.map((a) => "`" + a.id + "`").join(" / ")
          : "尚未注册任何 ACP 框架，请先用 `/acp` 注册后再续接。",
      };
    }
    const agent = getRegisteredAcpAgent(next.token);
    if (!agent || agent.enabled === false) {
      return { ok: false, message: "未找到已启用的 ACP 框架：`" + next.token + "`。" };
    }
    return {
      ok: true,
      targetRuntime: 'acp',
      targetAcpAgentId: agent.id,
      targetAcpAgentName: agent.name,
      rest: next.rest,
    };
  }
  const registered = getRegisteredAcpAgent(firstToken) || getRegisteredAcpAgent(lower);
  if (registered && registered.enabled !== false) {
    return {
      ok: true,
      targetRuntime: 'acp',
      targetAcpAgentId: registered.id,
      targetAcpAgentName: registered.name,
      rest: restAfterFirst,
    };
  }
  return {
    ok: false,
    message: "不支持的目标 Runtime：`" + firstToken + "`。可选：codex、claude、agy、cursor、doubao、kimi、zcode 或已注册的 ACP ID。",
  };
}

export function parseHandoffCommandArgs(rawArgs: string): ParsedHandoffCommand {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: 'picker' };

  const first = consumeNextWord(trimmed);
  if (!first) return { kind: 'picker' };
  const lowerFirst = first.token.toLowerCase();
  if (lowerFirst === 'status' && !first.rest.trim()) return { kind: 'status' };
  if ((lowerFirst === 'cancel' || lowerFirst === 'clear' || lowerFirst === 'off') && !first.rest.trim()) {
    return { kind: 'cancel' };
  }

  const target = resolveHandoffTarget(first.token, first.rest);
  if (!target.ok) return { kind: 'invalid', message: target.message };

  let cursor = target.rest;
  let createNewGroup = false;
  let newGroupName: string | undefined;
  let maxInlineMessages: number | undefined;
  let force = false;

  while (true) {
    const next = consumeNextWord(cursor);
    if (!next) {
      cursor = "";
      break;
    }
    if (!next.quoted && next.token === '--') {
      cursor = next.rest.trim();
      break;
    }
    if (!next.quoted && (next.token === '--new' || next.token === '--group')) {
      createNewGroup = true;
      cursor = next.rest;
      const maybeName = consumeNextWord(cursor);
      const restAfterName = maybeName?.rest.trim() || '';
      const followedByFlagOrSeparator = /^(?:--(?:\s|$|[a-z])|-n(?:\s|$)|-f(?:\s|$))/iu.test(restAfterName);
      if (maybeName && (maybeName.quoted || (!maybeName.token.startsWith('-') && (!restAfterName || followedByFlagOrSeparator)))) {
        newGroupName = maybeName.token.trim() || undefined;
        cursor = maybeName.rest;
      }
      continue;
    }
    if (!next.quoted && /^--(?:new|group|name)=(.+)$/u.test(next.token)) {
      const val = next.token.replace(/^--(?:new|group|name)=/u, "").trim();
      createNewGroup = true;
      if (val) newGroupName = val;
      cursor = next.rest;
      continue;
    }
    if (!next.quoted && (next.token === '--limit' || next.token === '-n')) {
      const valTok = consumeNextWord(next.rest);
      const parsed = valTok ? Number(valTok.token) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < MIN_HANDOFF_INLINE_MESSAGES || parsed > MAX_HANDOFF_INLINE_MESSAGES) {
        return {
          kind: 'invalid',
          message: "`--limit` 需为 " + String(MIN_HANDOFF_INLINE_MESSAGES) + " 到 " + String(MAX_HANDOFF_INLINE_MESSAGES) + " 之间的整数。",
        };
      }
      maxInlineMessages = parsed;
      cursor = valTok!.rest;
      continue;
    }
    if (!next.quoted && /^--limit=(.+)$/u.test(next.token)) {
      const parsed = Number(next.token.slice("--limit=".length));
      if (!Number.isSafeInteger(parsed) || parsed < MIN_HANDOFF_INLINE_MESSAGES || parsed > MAX_HANDOFF_INLINE_MESSAGES) {
        return {
          kind: 'invalid',
          message: "`--limit` 需为 " + String(MIN_HANDOFF_INLINE_MESSAGES) + " 到 " + String(MAX_HANDOFF_INLINE_MESSAGES) + " 之间的整数。",
        };
      }
      maxInlineMessages = parsed;
      cursor = next.rest;
      continue;
    }
    if (!next.quoted && (next.token === '--resume' || next.token === '--carry' || next.token === '--handoff')) {
      cursor = next.rest;
      continue;
    }
    if (!next.quoted && (next.token === '--force' || next.token === '-f')) {
      force = true;
      cursor = next.rest;
      continue;
    }
    cursor = cursor.trim();
    break;
  }

  return {
    kind: 'execute',
    targetRuntime: target.targetRuntime,
    ...(target.targetAcpAgentId ? { targetAcpAgentId: target.targetAcpAgentId } : {}),
    ...(target.targetAcpAgentName ? { targetAcpAgentName: target.targetAcpAgentName } : {}),
    createNewGroup,
    ...(newGroupName ? { newGroupName } : {}),
    ...(maxInlineMessages !== undefined ? { maxInlineMessages } : {}),
    ...(cursor.trim() ? { initialPrompt: cursor.trim() } : {}),
    ...(force ? { force: true } : {}),
  };
}

/** 识别 /runtime <target> --resume / --carry / --handoff 语法并转交给 /handoff。 */
export function extractRuntimeResumeHandoffArgs(runtimeArgs: string): string | null {
  if (!/(?:^|\s)--(?:resume|carry|handoff)(?=\s|$)/iu.test(runtimeArgs)) return null;
  return runtimeArgs
    .replace(/(?:^|[ \t]+)--(?:resume|carry|handoff)(?=[ \t\r\n]|$)/giu, " ")
    .replace(/[ \t]{2,}/gu, " ")
    .trim();
}

function buildHandoffPickerCard(options: {
  adapter: BaseChannelAdapter;
  msg: InboundMessage;
  binding: ChannelChat;
  store: BridgeStore;
}): { response: string; richCard: OutboundRichCard } {
  const session = options.store.getSession(options.binding.bridgeSessionId);
  const currentRuntime = getSessionActiveRuntime(session) || 'codex';
  const currentAcpAgentId = currentRuntime === 'acp' ? getSessionAcpAgentId(session) : undefined;
  const currentLabel = formatRuntimeDisplayName(currentRuntime, currentAcpAgentId);
  const pending = session ? readPendingCrossRuntimeHandoff(session.id) : null;
  const probed = session
    ? probeSessionHandoffSource({ session, binding: options.binding, store: options.store })
    : null;
  const scopeId = session?.id;
  const canCreateGroup = Boolean(options.adapter.provider === 'feishu' && options.adapter.createGroupChat && !options.msg.address.cloudDocument);

  const targets: Array<{ id: string; label: string; cmd: string }> = [];
  for (const rt of BUILTIN_RUNTIMES) {
    if (rt === currentRuntime) continue;
    targets.push({ id: rt, label: formatRuntimeDisplayName(rt), cmd: rt });
  }
  for (const agent of listRegisteredAcpAgents({ includeDisabled: false })) {
    if (currentRuntime === 'acp' && currentAcpAgentId === agent.id) continue;
    targets.push({ id: "acp:" + agent.id, label: "ACP · " + (agent.name || agent.id), cmd: "acp " + agent.id });
  }

  const chunkButtons = (buttons: OutboundCardActionButton[], size = 4): OutboundCardActionButton[][] => {
    const rows: OutboundCardActionButton[][] = [];
    for (let i = 0; i < buttons.length; i += size) rows.push(buttons.slice(i, i + size));
    return rows;
  };

  const inPlaceButtons: OutboundCardActionButton[] = targets.map((t) => ({
    text: "切到 " + t.label,
    type: 'primary',
    callbackData: buildCommandCallbackData("/handoff " + t.cmd, scopeId),
  }));

  const newGroupButtons: OutboundCardActionButton[] = canCreateGroup
    ? targets.slice(0, 6).map((t) => ({
        text: "新群 → " + t.label,
        callbackData: buildCommandCallbackData("/handoff " + t.cmd + " --new", scopeId),
      }))
    : [];

  const sections: OutboundRichCard['sections'] = [
    {
      fields: [
        ['当前 Runtime', currentLabel],
        ['可续接历史', probed ? probed.detail : '暂无可提取历史'],
        ['工作目录', getSessionWorkingDirectory(session) || '-'],
      ],
    },
  ];
  if (pending) {
    sections.push({
      markdown: "**当前会话有待注入上下文**：来自 " + pending.sourceRuntimeLabel + "（共 " + String(pending.totalMessageCount) + " 条，内联 " + String(pending.includedMessageCount) + " 条），发下一条消息自动携带。",
    });
  }
  sections.push({
    title: '本群续接（保留原会话，随时可 /runtime 切回）',
    actions: chunkButtons(inPlaceButtons, 4),
  });
  if (newGroupButtons.length > 0) {
    sections.push({
      title: '新群分叉续接（原群保持不动）',
      actions: chunkButtons(newGroupButtons, 3),
    });
  }

  const cardActions: OutboundCardActionButton[][] = [];
  if (pending) {
    cardActions.push([{
      text: '取消待注入上下文',
      type: 'danger',
      callbackData: buildCommandCallbackData('/handoff cancel', scopeId),
    }]);
  }

  const richCard: OutboundRichCard = {
    title: '跨 Runtime 续接会话',
    subtitle: '提取当前对话历史与操作线索，带入目标 Runtime 新会话继续处理',
    template: 'blue',
    sections,
    ...(cardActions.length > 0 ? { actions: cardActions } : {}),
    footer: [
      '用法：`/handoff <target> [首条指令]` 或 `/handoff <target> --new [新群名]`；也支持 `/runtime <target> --resume`。',
      '不带首条指令时零 Token 切换，下一条消息自动注入上下文；完整历史同时落盘归档以供目标 Agent 查阅。',
    ],
    updateKey: "handoff-picker:" + options.msg.address.channelType + ":" + options.msg.address.chatId,
    updateTtlMs: null,
  };

  const response = buildCommandFields(
    '跨 Runtime 续接会话',
    [
      ['当前 Runtime', currentLabel],
      ['可续接历史', probed ? probed.detail : '暂无可提取历史'],
    ],
    [
      '用法：`/handoff codex|claude|agy|cursor|doubao|kimi|zcode|<acp-id> [--new [群名]] [首条指令]`',
      '也可用 `/runtime <target> --resume`，或发送 `/handoff status` / `/handoff cancel`。',
    ],
    true,
  );
  return { response, richCard };
}

export async function handleHandoffSessionCommand(options: {
  adapter: BaseChannelAdapter;
  msg: InboundMessage;
  args: string;
  commandBinding: ChannelChat | null;
  store: BridgeStore;
  deps?: SessionCommandDeps;
  markdown: boolean;
}): Promise<SessionCommandResult> {
  const { adapter, msg, store, deps, markdown } = options;
  const binding = options.commandBinding || router.resolve(msg.address);
  const sourceSession = store.getSession(binding.bridgeSessionId);
  if (!sourceSession) {
    return { response: '当前聊天尚未绑定会话，无法执行跨 Runtime 续接。' };
  }

  const parsed = parseHandoffCommandArgs(options.args);
  if (parsed.kind === 'picker') {
    const picker = buildHandoffPickerCard({ adapter, msg, binding, store });
    return { response: picker.response, richCard: picker.richCard };
  }
  if (parsed.kind === 'invalid') {
    return { response: parsed.message };
  }
  if (parsed.kind === 'status') {
    const pending = readPendingCrossRuntimeHandoff(sourceSession.id);
    if (!pending) {
      return {
        response: buildCommandFields(
          '跨 Runtime 续接状态',
          [['当前状态', '无待注入上下文']],
          ['发送 `/handoff` 选择目标 Runtime，或 `/handoff <target> [首条指令]` 开始跨 Runtime 续接。'],
          markdown,
        ),
      };
    }
    return {
      response: buildCommandFields(
        '跨 Runtime 续接状态',
        [
          ['来源 Runtime', pending.sourceRuntimeLabel],
          ['目标 Runtime', formatRuntimeDisplayName(pending.targetRuntime, pending.targetAcpAgentId)],
          ['携带历史', '共 ' + String(pending.totalMessageCount) + ' 条（内联 ' + String(pending.includedMessageCount) + ' 条）'],
          ['完整归档', pending.archivePath],
        ],
        ['下一条发送给本会话的普通消息会自动附带接力上下文；如需取消请发送 `/handoff cancel`。'],
        markdown,
      ),
    };
  }
  if (parsed.kind === 'cancel') {
    const cleared = clearPendingCrossRuntimeHandoff(sourceSession.id);
    return {
      response: cleared
        ? '已取消当前会话的待注入跨 Runtime 上下文；后续消息将作为普通新对话发送。'
        : '当前会话没有待注入的跨 Runtime 上下文。',
    };
  }

  const sourceRuntime = getSessionActiveRuntime(sourceSession) || 'codex';
  const sourceAcpAgentId = sourceRuntime === 'acp' ? getSessionAcpAgentId(sourceSession) : undefined;
  const sameTarget = parsed.targetRuntime === sourceRuntime
    && (parsed.targetRuntime !== 'acp' || parsed.targetAcpAgentId === sourceAcpAgentId);
  if (sameTarget && !parsed.createNewGroup) {
    return {
      response: "当前会话已经处于 " + formatRuntimeDisplayName(sourceRuntime, sourceAcpAgentId) + "。如需新开分支群请加 `--new`，如需清空重开请用 `/clear`。",
    };
  }

  const targetCmdToken = parsed.targetRuntime === 'acp' && parsed.targetAcpAgentId
    ? "acp " + parsed.targetAcpAgentId
    : parsed.targetRuntime;

  if (!parsed.createNewGroup && !parsed.force && sessionHasActiveRuntimeTurn(deps, sourceSession)) {
    let blockedCard: OutboundRichCard | undefined;
    const response = buildRuntimeSwitchWhileRunningResponse({
      sessionId: sourceSession.id,
      richCard: (card) => { blockedCard = card; },
      commandLabel: "`/handoff " + targetCmdToken + "`",
      runtime: sourceRuntime,
      markdown,
    });
    return { response, ...(blockedCard ? { richCard: blockedCard } : {}) };
  }

  let checkpointSignature: string | undefined;
  if (msg.replyToMessageId && sourceRuntime === 'codex') {
    const checkpoint = readCardForkCheckpoint(msg.address.channelType, msg.address.chatId, msg.replyToMessageId);
    if (checkpoint && checkpoint.sessionId === sourceSession.id) {
      checkpointSignature = checkpoint.signature;
    }
  }

  let transcript;
  try {
    transcript = await extractSessionHandoffTranscriptAsync({
      session: sourceSession,
      binding,
      store,
      checkpointSignature,
    });
  } catch (error) {
    return {
      response: "提取源会话上下文失败：" + (error instanceof Error ? error.message : String(error)),
    };
  }

  if (transcript.messages.length === 0) {
    return {
      response: "当前 " + transcript.sourceRuntimeLabel + " 会话还没有可提取的对话历史。如需直接切换到空白会话，请使用 `/runtime " + targetCmdToken + "`。",
    };
  }

  const targetLabel = formatRuntimeDisplayName(parsed.targetRuntime, parsed.targetAcpAgentId || parsed.targetAcpAgentName);
  const workDir = getSessionWorkingDirectory(sourceSession) || process.cwd();

  if (parsed.createNewGroup) {
    if (adapter.provider !== 'feishu' || !adapter.createGroupChat || msg.address.cloudDocument) {
      return { response: '当前通道不支持 `--new` 新建群聊续接；请去掉 `--new` 在当前聊天直接续接。' };
    }
    if (!msg.address.userId) {
      return { response: '无法确定当前操作者，未创建跨 Runtime 续接群。' };
    }
    const baseName = (sourceSession.name || transcript.sourceRuntimeLabel)
      .replace(/\s+\((?:Claude Code|Kimi Code|Cursor Agent|ZCode|Doubao|Antigravity|ACP[^)]*|Codex)\)$/u, "");
    const desiredName = parsed.newGroupName || (baseName + " → " + targetLabel);
    const validated = validateNewSessionName(desiredName);
    if (!validated.ok) return { response: validated.message };

    let group: Awaited<ReturnType<NonNullable<BaseChannelAdapter['createGroupChat']>>>;
    try {
      group = await adapter.createGroupChat({
        name: validated.name,
        ownerUserId: msg.address.userId,
        userIds: [msg.address.userId],
      });
    } catch (error) {
      return {
        response: "创建跨 Runtime 续接群失败：" + (error instanceof Error ? error.message : String(error)) + "。原会话未改变。",
      };
    }

    const newAddress = {
      ...msg.address,
      chatId: group.chatId,
      chatKind: 'group' as const,
      displayName: group.name || validated.name,
      feishuTopic: undefined,
      cloudDocument: undefined,
    };
    const targetSession = createRuntimeSessionForChat({
      store,
      runtime: parsed.targetRuntime,
      baseSession: sourceSession,
      chatId: group.chatId,
      binding,
      acpAgentId: parsed.targetAcpAgentId,
      acpAgentName: parsed.targetAcpAgentName,
    });
    store.updateSession(targetSession.id, { name: group.name || validated.name }, { touch: false });
    const newBinding = store.upsertChannelChat({
      ...newAddress,
      bridgeSessionId: targetSession.id,
      runtimeBridgeSessionIds: parsed.targetRuntime === 'acp' && parsed.targetAcpAgentId
        ? { acpAgents: { [parsed.targetAcpAgentId]: targetSession.id } }
        : { [parsed.targetRuntime]: targetSession.id },
    });
    const handoff = prepareCrossRuntimeHandoff({
      transcript,
      targetSessionId: targetSession.id,
      targetRuntime: parsed.targetRuntime,
      targetAcpAgentId: parsed.targetAcpAgentId,
      maxInlineMessages: parsed.maxInlineMessages ?? DEFAULT_HANDOFF_INLINE_MESSAGES,
    });
    if (deps) scheduleMirrorSubscriptionsBestEffort(deps, "handoff new-group " + parsed.targetRuntime);

    const link = adapter.buildChatOpenLink?.(group.chatId)
      || ("https://applink.feishu.cn/client/chat/open?openChatId=" + encodeURIComponent(group.chatId));
    const postDeliveryUserMessages = parsed.initialPrompt
      ? [{
          address: newAddress,
          text: parsed.initialPrompt,
          messageId: "manual:handoff:" + handoff.id,
        }]
      : undefined;

    return {
      response: [
        "已创建跨 Runtime 续接群「" + (group.name || validated.name) + "」：[打开群聊](" + link + ")",
        '',
        "- 交接方向：" + transcript.sourceRuntimeLabel + " → " + targetLabel,
        "- 携带历史：共 " + String(handoff.totalMessageCount) + " 条（内联 " + String(handoff.includedMessageCount) + " 条，来源：" + transcript.sourceLabel + "）",
        "- 工作目录：`" + workDir + "`",
        parsed.initialPrompt
          ? '- 已自动在新群投递首条指令并附带接力上下文，原群会话保持不变。'
          : '- 原群会话保持不变。进入新群发送第一条消息时会自动附带上下文（发消息前可先用 `/model`、`/reasoning` 或 `/mode` 调整参数）。',
      ].join('\n'),
      afterDelivery: async () => {
        const notice = await deliverBridgeNotice(
          adapter,
          newAddress,
          [
            "已从「" + (sourceSession.name || transcript.sourceRuntimeLabel) + "」跨 Runtime 续接到 " + targetLabel + "。",
            "- 历史上下文：共 " + String(handoff.totalMessageCount) + " 条（首轮消息自动附带最近 " + String(handoff.includedMessageCount) + " 条，完整归档在 `" + handoff.archivePath + "`）。",
            parsed.initialPrompt
              ? '- 正在使用首条指令启动接力对话…'
              : '- 直接发送你的下一条需求即可无缝继续；如需调整模型或思考级别，可先发送 `/model` 或 `/current`。',
          ].join('\n'),
          { sessionId: newBinding.bridgeSessionId },
        );
        if (!notice.ok) throw new Error(notice.error || '跨 Runtime 续接群通知发送失败');
        await adapter.notifyGroupChatCreated?.(newAddress, group);
      },
      ...(postDeliveryUserMessages ? { postDeliveryUserMessages } : {}),
    };
  }

  const nextSession = createRuntimeSessionForChat({
    store,
    runtime: parsed.targetRuntime,
    baseSession: sourceSession,
    chatId: msg.address.chatId,
    binding,
    acpAgentId: parsed.targetAcpAgentId,
    acpAgentName: parsed.targetAcpAgentName,
  });
  const handoff = prepareCrossRuntimeHandoff({
    transcript,
    targetSessionId: nextSession.id,
    targetRuntime: parsed.targetRuntime,
    targetAcpAgentId: parsed.targetAcpAgentId,
    maxInlineMessages: parsed.maxInlineMessages ?? DEFAULT_HANDOFF_INLINE_MESSAGES,
  });

  const previousIds = binding.runtimeBridgeSessionIds || {};
  const previousAcpAgents = { ...(previousIds.acpAgents || {}) };
  if (sourceRuntime === 'acp' && sourceAcpAgentId) {
    previousAcpAgents[sourceAcpAgentId] = sourceSession.id;
  }
  if (parsed.targetRuntime === 'acp' && parsed.targetAcpAgentId) {
    previousAcpAgents[parsed.targetAcpAgentId] = nextSession.id;
  }
  const runtimeBridgeSessionIds = {
    ...previousIds,
    ...(sourceRuntime !== 'acp' ? { [sourceRuntime]: sourceSession.id } : {}),
    ...(parsed.targetRuntime !== 'acp' ? { [parsed.targetRuntime]: nextSession.id } : {}),
    ...(Object.keys(previousAcpAgents).length > 0 ? { acpAgents: previousAcpAgents } : {}),
  };

  store.updateChannelChat(binding.id, {
    bridgeSessionId: nextSession.id,
    runtimeBridgeSessionIds,
  });
  if (deps) scheduleMirrorSubscriptionsBestEffort(deps, "handoff " + parsed.targetRuntime);

  const returnRuntimeCmd = sourceRuntime === 'acp' && sourceAcpAgentId
    ? "/runtime acp " + sourceAcpAgentId
    : "/runtime " + sourceRuntime;

  const fields: Array<[string, string]> = [
    ['交接方向', transcript.sourceRuntimeLabel + ' → ' + targetLabel],
    ['携带历史', '共 ' + String(handoff.totalMessageCount) + ' 条（内联 ' + String(handoff.includedMessageCount) + ' 条）'],
    ['工作目录', workDir],
    ['新会话 ID', nextSession.id.slice(0, 8)],
  ];
  const notes = [
    "完整历史已归档到 `" + handoff.archivePath + "`（数据来源：" + transcript.sourceLabel + "）。",
    parsed.initialPrompt
      ? '已携带上下文自动投递首条指令，正在启动目标 Runtime 执行…'
      : '本轮未消耗模型 Token；直接发送下一条消息即会自动携带上下文继续对话（也可先用 `/model` / `/current` 调整模型与参数）。',
    "原 " + transcript.sourceRuntimeLabel + " 会话已保留，随时发送 `" + returnRuntimeCmd + "` 可切回原会话。",
  ];

  const richCard: OutboundRichCard = {
    title: "已续接到 " + targetLabel,
    subtitle: "来自 " + transcript.sourceRuntimeLabel + " · 共 " + String(handoff.totalMessageCount) + " 条历史",
    template: 'green',
    sections: [
      { fields },
      { markdown: notes.join('\n') },
    ],
    actions: [[
      { text: '选择模型 /model', callbackData: buildCommandCallbackData('/model', nextSession.id) },
      { text: '切回原 Runtime', callbackData: buildCommandCallbackData(returnRuntimeCmd, nextSession.id) },
      ...(!parsed.initialPrompt
        ? [{
            text: '取消上下文注入',
            callbackData: buildCommandCallbackData('/handoff cancel', nextSession.id),
          }]
        : []),
    ]],
    updateKey: "handoff-picker:" + msg.address.channelType + ":" + msg.address.chatId,
    updateTtlMs: null,
  };

  const postDeliveryUserMessages = parsed.initialPrompt
    ? [{
        address: msg.address,
        text: parsed.initialPrompt,
        messageId: "manual:handoff:" + handoff.id,
      }]
    : undefined;

  return {
    response: buildCommandFields("已跨 Runtime 续接到 " + targetLabel, fields, notes, markdown),
    richCard,
    ...(postDeliveryUserMessages ? { postDeliveryUserMessages } : {}),
  };
}
