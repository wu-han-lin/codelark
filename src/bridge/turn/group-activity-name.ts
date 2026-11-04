/**
 * 飞书群名上的固定运行状态。Bridge 在 bot 前缀后写成 [running]，
 * 在完成提醒 @ 到任务 owner 时写成 [done]，例如 [codelark][running]任务。
 * Agent 不参与维护。停掉或失败的回合去掉状态标记。
 */
import type { BaseChannelAdapter } from '../../channels/contracts.js';
import type { ChannelChat } from '../../domain/index.js';
import { getBridgeContext } from '../context.js';

export type GroupActivityStatus = 'running' | 'done';

const FEISHU_GROUP_NAME_MAX = 60;
const ACTIVITY_TOKEN = /^\[(?:running|done)\]/;
const BRACKET_TOKEN = /^\[[^\]]+\]/;
const appliedStatus = new Map<string, GroupActivityStatus | 'clear'>();
const renameChain = new Map<string, Promise<void>>();

export function resetGroupActivityNamesForTests(): void {
  appliedStatus.clear();
  renameChain.clear();
}

function fitGroupName(head: string, tail: string): string {
  const headChars = [...head];
  if (headChars.length >= FEISHU_GROUP_NAME_MAX) return headChars.slice(0, FEISHU_GROUP_NAME_MAX).join('');
  const room = FEISHU_GROUP_NAME_MAX - headChars.length;
  return head + [...tail].slice(0, room).join('');
}

/**
 * 状态标记紧跟 bot 前缀：[codelark][running]任务。
 * 已有的 [bot] 保持不动；没有括号前缀时补上 botName。
 * 旧的 [running][codelark] 会改回 bot 在前。clear 只去掉状态标记。
 */
export function groupNameWithActivity(
  currentName: string,
  status: GroupActivityStatus | 'clear',
  botName?: string,
): string {
  const normalized = currentName.trim().replace(ACTIVITY_TOKEN, '');
  const bot = botName?.trim() || '';
  const botPrefix = bot ? `[${bot}]` : '';
  const existingBracket = normalized.match(BRACKET_TOKEN)?.[0] || '';
  let prefix = '';
  if (botPrefix && normalized.startsWith(botPrefix)) prefix = botPrefix;
  else if (existingBracket) prefix = existingBracket;
  else if (status !== 'clear' && botPrefix) prefix = botPrefix;
  const rest = (prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized)
    .replace(ACTIVITY_TOKEN, '');
  if (status === 'clear') return `${prefix}${rest}`;
  return fitGroupName(`${prefix}[${status}]`, rest);
}

export async function syncGroupActivityName(
  adapter: BaseChannelAdapter,
  target: Pick<ChannelChat, 'id' | 'bridgeSessionId' | 'channelType' | 'chatId'>,
  status: GroupActivityStatus | 'clear',
): Promise<void> {
  if (adapter.provider !== 'feishu' || !adapter.getGroupChatInfo || !adapter.renameGroupChat) return;
  const key = `${target.channelType}:${target.chatId}`;
  const run = async (): Promise<void> => {
    try {
      const binding = getBridgeContext().store.getChannelChat(target.channelType, target.chatId);
      if (!binding || binding.id !== target.id || binding.bridgeSessionId !== target.bridgeSessionId
        || binding.chatKind !== 'group' || binding.cloudDocumentChat) return;
      if (appliedStatus.get(key) === status) return;
      const info = await adapter.getGroupChatInfo!(binding.chatId);
      const current = info?.name?.trim() || '';
      if (!current) return;
      const next = groupNameWithActivity(current, status, adapter.getBotDisplayName());
      if (!next || next === current) {
        appliedStatus.set(key, status);
        return;
      }
      await adapter.renameGroupChat!(binding.chatId, next, { exact: true });
      appliedStatus.set(key, status);
    } catch (error) {
      console.error('[bridge] Group activity rename failed:', error instanceof Error ? error.message : error);
    }
  };
  const next = (renameChain.get(key) || Promise.resolve()).then(run, run);
  renameChain.set(key, next);
  await next;
}
