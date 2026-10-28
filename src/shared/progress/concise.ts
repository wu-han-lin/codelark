import type { StreamingHistoryItem } from '../../domain/progress.js';

export function conciseProgressText(toolCount: number): string {
  return `工具调用 · ${toolCount} (concise模式, 不可展开, /concise off切回)`;
}

export function conciseProgressHistory(toolCount: number): StreamingHistoryItem[] {
  return [{ type: 'markdown', role: 'assistant', variant: 'concise_progress', content: conciseProgressText(toolCount) }];
}
