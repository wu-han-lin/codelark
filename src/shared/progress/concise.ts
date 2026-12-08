export function conciseProgressText(toolCount: number): string {
  return `工具调用 · ${toolCount} (concise模式)`;
}

export function conciseProgressHistory(toolCount: number): Array<{
  type: 'markdown';
  role: 'assistant';
  variant: 'concise_progress';
  content: string;
}> {
  return [{ type: 'markdown', role: 'assistant', variant: 'concise_progress', content: conciseProgressText(toolCount) }];
}
