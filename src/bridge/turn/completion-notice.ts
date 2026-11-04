import { createHash } from 'node:crypto';
import type { BaseChannelAdapter } from '../../channels/contracts.js';
import { deliver } from '../../channels/delivery/deliver.js';
import type { ChannelChat } from '../../domain/index.js';
import { getBridgeContext } from '../context.js';
import { syncGroupActivityName } from './group-activity-name.js';

/** Read the latest sender at completion, including input received while the agent was running. */
export async function notifyTurnCompleted(
  adapter: BaseChannelAdapter,
  target: Pick<ChannelChat, 'id' | 'bridgeSessionId' | 'channelType' | 'chatId'>,
  streamKey: string,
  replyToMessageId?: string,
): Promise<void> {
  if (adapter.provider !== 'feishu') return;
  const { store } = getBridgeContext();
  const binding = store.getChannelChat(target.channelType, target.chatId);
  if (!binding || binding.id !== target.id || binding.bridgeSessionId !== target.bridgeSessionId
    || binding.chatKind !== 'group' || binding.cloudDocumentChat) return;
  const userId = binding.chatUserId;
  if (!userId || !/^ou_[a-zA-Z0-9]+$/.test(userId)) return;

  const key = `turn-completed:${binding.id}:${binding.bridgeSessionId}:${streamKey}`;
  const text = `<at user_id="${userId}">用户</at> 已完成`;
  const result = await deliver(adapter, {
    address: { channelType: binding.channelType, chatId: binding.chatId, chatKind: 'group' },
    text,
    replyToMessageId,
    platformMessage: { msgType: 'text', content: { text },
      uuid: createHash('sha256').update(key).digest('hex').slice(0, 32) },
  }, { sessionId: binding.bridgeSessionId, dedupKey: key });
  if (!result.ok) {
    console.error('[bridge] Completion mention failed:', { bindingId: binding.id, streamKey, error: result.error });
    return;
  }
  await syncGroupActivityName(adapter, binding, 'done');
}
