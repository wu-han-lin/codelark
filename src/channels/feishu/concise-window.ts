import type { StreamingHistoryItem } from '../../domain/progress.js';
import { buildToolProgressBlocks } from '../../shared/progress/tool-rendering.js';

export const CONCISE_CARD_BYTES = 30_000;
export const CONCISE_CARD_COMPONENTS = 200;
export const CONCISE_UPDATE_RESERVE_BYTES = 2_048;
export const CONCISE_UPDATE_RESERVE_COMPONENTS = 8;
export const CONCISE_CONTEXT_BYTES = 4_096;

type Atom = { key: string; item: StreamingHistoryItem; active: boolean };

export interface ConciseWindow {
  items: StreamingHistoryItem[];
  evicted: Set<string>;
}

function atoms(history: StreamingHistoryItem[]): Atom[] {
  return history.flatMap((item, index): Atom[] => {
    if (item.type === 'markdown' && (item.role === 'user' || item.role === 'thinking'
      || (item.variant === 'concise_progress' && history.length > 1) || item.variant === 'final_response')) return [];
    if (item.type === 'tool_panel') return item.tools.map(tool => ({
      key: `tool:${tool.id}`, item: { ...item, tools: [tool] }, active: tool.status === 'running',
    }));
    return [{ key: `text:${item.elementId || index}`, item, active: item.type === 'markdown' && item.streaming === true }];
  });
}

function previewText(item: StreamingHistoryItem): { title: string; text: string } {
  if (item.type === 'tool_panel') {
    const block = buildToolProgressBlocks(item.tools, { maxItems: null })[0]!;
    return { title: `${block.presentation.title} · ${block.statusLabel}`, text: block.detail };
  }
  if (item.type === 'markdown') return { title: '过程说明', text: item.content };
  if (item.type === 'runtime_notice') return { title: item.notice.title, text: item.notice.message };
  return { title: `已发送 · ${item.event.targetChatName}`, text: item.event.messageText };
}

function preview(item: StreamingHistoryItem, length: number): StreamingHistoryItem {
  const { title, text } = previewText(item);
  // Plain text previews cannot leave half a Markdown fence or a surrogate pair.
  const excerpt = Array.from(text).slice(0, length).join('').replace(/`/g, '\u02cb');
  return { type: 'markdown', role: 'assistant', elementId: item.type !== 'tool_panel' ? item.elementId : undefined,
    content: `${title}\n\n${excerpt}\n\n[预览已截断，完整内容见详情]` };
}

/** The caller measures the entire rendered card, including metadata and controls. */
export function selectConciseWindow(
  history: StreamingHistoryItem[],
  fits: (items: StreamingHistoryItem[]) => boolean,
  previouslyEvicted: ReadonlySet<string> = new Set(),
): ConciseWindow {
  const evicted = new Set(previouslyEvicted);
  const source = atoms(history);
  let selected = source.filter(atom => !evicted.has(atom.key));
  const items = () => selected.map(atom => atom.item);
  if (fits(items())) return { items: items(), evicted };

  // Keep the newest unit even when it alone is too large; it gets a preview.
  const newestKey = source.at(-1)?.key;
  for (const atom of [...selected]) {
    if (atom.active || atom.key === newestKey) continue;
    selected = selected.filter(candidate => candidate.key !== atom.key);
    evicted.add(atom.key);
    if (fits(items())) return { items: items(), evicted };
  }

  const originals = [...selected];
  selected = selected.map(atom => ({ ...atom, item: preview(atom.item, 0) }));
  if (!fits(items())) {
    const running = originals.filter(atom => atom.active && atom.item.type === 'tool_panel').length;
    const summary: StreamingHistoryItem = { type: 'markdown', role: 'assistant',
      content: `执行中：${running} 项工具调用${originals.some(atom => atom.active && atom.item.type === 'markdown') ? '，正在输出过程说明' : ''}。内容超出当前卡片容量，完整记录见详情。` };
    if (!fits([summary])) throw new Error('Concise card metadata leaves no room for progress');
    return { items: [summary], evicted };
  }

  // Allocate remaining bytes to recent units first, without changing their order.
  for (let index = selected.length - 1; index >= 0; index--) {
    const original = originals[index]!;
    selected[index] = original;
    if (fits(items())) continue;
    let low = 0;
    let high = Array.from(previewText(original.item).text).length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      selected[index] = { ...original, item: preview(original.item, middle) };
      if (fits(items())) low = middle;
      else high = middle - 1;
    }
    selected[index] = { ...original, item: preview(original.item, low) };
  }
  return { items: items(), evicted };
}
