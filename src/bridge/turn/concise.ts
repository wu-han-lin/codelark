import type { StreamingHistoryItem, HistoryForkSource } from '../../domain/progress.js';

export { conciseProgressHistory } from '../../shared/progress/concise.js';

export function conciseHistory(text: string, forkSource?: HistoryForkSource): StreamingHistoryItem[] {
  return [{ type: 'markdown', role: 'assistant', content: text, ...(forkSource ? { forkSource } : {}) }];
}

export function conciseTerminalText(text: string, status: 'completed' | 'interrupted' | 'error'): string {
  if (status === 'interrupted') return [text.trim(), '已停止。'].filter(Boolean).join('\n\n');
  return text.trim() || (status === 'error' ? '执行失败，未生成最终答复。' : '已完成，未生成文字答复。');
}
