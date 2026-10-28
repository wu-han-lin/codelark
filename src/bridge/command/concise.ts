import { createConfigService } from '../../configuration/service.js';
import { getBridgeContext } from '../host/context.js';
import * as router from '../session/channel-router.js';
import { sessionUsesConcise } from '../session/concise.js';
import type { InboundMessage } from '../../domain/index.js';

export function handleConciseCommand(msg: InboundMessage, args: string): string {
  const token = args.trim().toLowerCase();
  if (!['', 'on', 'off', 'status'].includes(token)) {
    return '用法：/concise 或 /concise on 开启，/concise off 关闭，/concise status 查看。设置未更新。';
  }
  const store = getBridgeContext().store;
  const binding = store.getChannelChat(msg.address.channelType, msg.address.chatId) || router.resolve(msg.address);
  const session = store.getSession(binding.bridgeSessionId);
  if (!session) return '当前会话不存在，无法设置 concise 模式。';
  const enabled = token === 'status' ? sessionUsesConcise(session.id) : token !== 'off';
  if (token !== 'status') {
    createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { session: { concise: enabled } });
  }
  return `Concise ${enabled ? 'on：执行中仅显示工具调用计数，结束后显示最终答复。' : 'off：显示完整执行过程。'}${token === 'status' ? '' : '\n已保存到当前会话，从下一轮回复生效。'}`;
}
