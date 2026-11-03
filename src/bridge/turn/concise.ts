import type { StreamingHistoryItem, HistoryForkSource } from '../../domain/progress.js';
import type { StructuredStreamingUiMetadata } from '../../channels/contracts.js';

export { conciseProgressHistory } from '../../shared/progress/concise.js';

export function conciseContextMetadata(state: {
  historyItems: StreamingHistoryItem[];
  goalStatus?: StructuredStreamingUiMetadata['goalStatus'];
}): Pick<StructuredStreamingUiMetadata, 'userPrompt' | 'goalStatus'> {
  const user = state.historyItems.findLast(item => item.type === 'markdown' && item.role === 'user');
  return {
    userPrompt: user?.type === 'markdown'
      ? { text: user.content, ...(user.inputMessageId ? { messageId: user.inputMessageId } : {}) }
      : null,
    goalStatus: state.goalStatus ? { ...state.goalStatus } : null,
  };
}

export function conciseHistory(text: string, forkSource?: HistoryForkSource): StreamingHistoryItem[] {
  return [{ type: 'markdown', role: 'assistant', content: text, ...(forkSource ? { forkSource } : {}) }];
}

export function conciseTerminalText(text: string, status: 'completed' | 'interrupted' | 'error'): string {
  if (status === 'interrupted') return [text.trim(), '已停止。'].filter(Boolean).join('\n\n');
  return text.trim() || (status === 'error' ? '执行失败，未生成最终答复。' : '已完成，未生成文字答复。');
}
