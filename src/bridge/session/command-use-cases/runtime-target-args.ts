/**
 * /handoff 与 /fork 共用的目标 Runtime 参数解析工具。
 *
 * - consumeNextWord：逐个读取命令 token，保留引号内空格。
 * - resolveHandoffTarget：把 `claude` / `acp <id>` / `<已注册 ACP ID>` 解析为目标 Runtime。
 * - parseHandoffInlineLimit：校验 `--limit N`（首轮内联历史条数）。
 */

import type { RuntimeAgent } from '../../../domain/index.js';
import { getRegisteredAcpAgent, listRegisteredAcpAgents } from '../../../runtime/acp/registry.js';
import { MAX_HANDOFF_INLINE_MESSAGES, MIN_HANDOFF_INLINE_MESSAGES } from '../cross-runtime-handoff.js';

export const BUILTIN_HANDOFF_RUNTIMES: readonly Exclude<RuntimeAgent, 'acp'>[] = [
  'codex',
  'claude',
  'agy',
  'cursor',
  'doubao',
  'kimi',
  'zcode',
];

export function isBuiltinHandoffRuntime(token: string): token is Exclude<RuntimeAgent, 'acp'> {
  return (BUILTIN_HANDOFF_RUNTIMES as readonly string[]).includes(token);
}

/** 读取下一个 token；引号包裹的 token 保留内部空格，未闭合引号吞掉剩余全部文本。 */
export function consumeNextWord(input: string): { token: string; quoted: boolean; rest: string } | null {
  const trimmedStart = input.replace(/^[ \t]+/u, '');
  if (!trimmedStart) return null;
  const first = trimmedStart[0]!;
  if (first === '"' || first === "'") {
    let end = 1;
    while (end < trimmedStart.length && trimmedStart[end] !== first) {
      end += 1;
    }
    if (end >= trimmedStart.length) {
      return { token: trimmedStart.slice(1), quoted: true, rest: '' };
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

export function resolveHandoffTarget(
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
  if (isBuiltinHandoffRuntime(lower)) {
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
          ? '请指定目标 ACP 框架 ID：' + enabled.map((a) => '`' + a.id + '`').join(' / ')
          : '尚未注册任何 ACP 框架，请先用 `/acp` 注册后再续接。',
      };
    }
    const agent = getRegisteredAcpAgent(next.token);
    if (!agent || agent.enabled === false) {
      return { ok: false, message: '未找到已启用的 ACP 框架：`' + next.token + '`。' };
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
    message: '不支持的目标 Runtime：`' + firstToken + '`。可选：codex、claude、agy、cursor、doubao、kimi、zcode 或已注册的 ACP ID。',
  };
}

export function parseHandoffInlineLimit(raw: string | undefined): { ok: true; value: number } | { ok: false; message: string } {
  const parsed = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_HANDOFF_INLINE_MESSAGES || parsed > MAX_HANDOFF_INLINE_MESSAGES) {
    return {
      ok: false,
      message: '`--limit` 需为 ' + String(MIN_HANDOFF_INLINE_MESSAGES) + ' 到 ' + String(MAX_HANDOFF_INLINE_MESSAGES) + ' 之间的整数。',
    };
  }
  return { ok: true, value: parsed };
}
