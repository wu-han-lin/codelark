import crypto from 'node:crypto';
import type { StreamingHistoryItem } from '../../domain/progress.js';
import { ToolDetailsStore, type ToolDetailsView } from '../../storage/tool-details.js';
import { buildCardActionElements, buildStreamingHistoryElementsFromItems } from './markdown.js';
import { buildHistoryPage } from './streaming-history-page.js';
import { parseTopicConversationId } from './customer-service.js';

export const TOOL_DETAILS_CALLBACK_PREFIX = 'clk-tools:';
const PAGE_BYTES = 18_000;

function components(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) return value.reduce((count, item) => count + components(item), 0);
  const record = value as Record<string, unknown>;
  return (typeof record.tag === 'string' ? 1 : 0) + Object.values(record).reduce<number>((count, item) => count + components(item), 0);
}

export function renderToolDetailsPage(id: string, view: ToolDetailsView): Record<string, unknown> {
  const callback = (action: string) => `${TOOL_DETAILS_CALLBACK_PREFIX}${id}:${view.version}:${action}`;
  const content = (items: StreamingHistoryItem[]) => buildStreamingHistoryElementsFromItems('', items, 'tool_details', { fullOutput: true })
    .flatMap(element => element.element_id === 'stream_history' ? element.elements as Record<string, unknown>[] : [element])
    .map(element => element.tag === 'collapsible_panel' ? { ...element, expanded: true } : element);
  const build = (items: StreamingHistoryItem[], hasMore: boolean) => ({
    schema: '2.0',
    config: { wide_screen_mode: true, enable_forward_interaction: false },
    header: { title: { tag: 'plain_text', content: `过程详情 · 第 ${view.page + 1} 页` }, template: 'grey' },
    body: { elements: [
      { tag: 'markdown', content: `<font color='grey'>工具调用 · ${view.snapshot.tools.length} · ${view.snapshot.status === 'running' ? '执行中' : view.snapshot.status === 'completed' ? '已完成' : view.snapshot.status === 'error' ? '执行异常' : '已中断'} · ${new Date(view.snapshot.updatedAt).toISOString()}</font>` },
      ...(items.length ? content(items)
        : [{ tag: 'markdown', content: '暂无过程记录' }]),
      ...buildCardActionElements([[
        { text: '上一页', callbackData: callback(String(Math.max(0, view.page - 1))), disabled: view.page === 0 },
        { text: '下一页', callbackData: callback(String(view.page + 1)), disabled: !hasMore },
        { text: '刷新', callbackData: callback('refresh') },
      ]]),
    ] },
  });
  const fullTool = (tool: (typeof view.snapshot.tools)[number]) => ({
    ...tool,
    // Runtime adapters may retain a decoded full result alongside a clipped JSON summary.
    output: tool.detail && 'output' in tool.detail && typeof tool.detail.output === 'string'
      ? tool.detail.output : tool.output,
    showOutput: true,
  });
  const processHistory: StreamingHistoryItem[] = view.snapshot.history
    ? view.snapshot.history.map(item => item.type === 'tool_panel' ? { ...item, tools: item.tools.map(fullTool) } : item)
    : [{ type: 'tool_panel', tools: view.snapshot.tools.map(fullTool) }];
  const context = (view.snapshot.context || []).filter(item => item.type !== 'markdown'
    || !processHistory.some(previous => previous.type === 'markdown' && previous.role === item.role && previous.content === item.content));
  const history = [...context, ...processHistory];
  const cursor = view.cursors[view.page];
  if (!cursor) throw new Error('工具详情页码无效，请刷新');
  const page = buildHistoryPage(history, cursor, items => {
    const card = build(items, true);
    return Buffer.byteLength(JSON.stringify(card), 'utf8') <= PAGE_BYTES && components(card) <= 150;
  }, true, true);
  if (page.hasMore) view.cursors[view.page + 1] = page.next;
  return build(page.items, page.hasMore);
}

interface ToolDetailsTransport {
  reply(chatId: string, messageId: string, card: Record<string, unknown>, uuid: string): Promise<string>;
  update(messageId: string, card: Record<string, unknown>): Promise<void>;
}

export class ToolDetailsController {
  private jobs = new Map<string, Promise<void>>();
  constructor(private store: ToolDetailsStore, private channelType: string, private transport: ToolDetailsTransport) {}

  async handle(callback: string, chatId: string, messageId: string): Promise<void> {
    const match = /^clk-tools:([a-f0-9]{32}):(open|[a-f0-9]{8}):(refresh|\d+)?$/u.exec(callback)
      ?? /^clk-tools:([a-f0-9]{32}):(open)$/u.exec(callback);
    if (!match) throw new Error('无效的工具详情操作');
    const [, id, version, action] = match;
    const previous = this.jobs.get(id!) ?? Promise.resolve();
    // A failed request must not poison subsequent retries; its caller still receives the failure.
    const job = previous.catch(() => {}).then(() => this.apply(id!, version!, action, chatId, messageId));
    this.jobs.set(id!, job);
    try { await job; }
    finally { if (this.jobs.get(id!) === job) this.jobs.delete(id!); }
  }

  private async apply(id: string, version: string, action: string | undefined, chatId: string, messageId: string): Promise<void> {
    const latest = this.store.readSnapshot(id);
    const sourceChatId = latest && (parseTopicConversationId(latest.chatId)?.chatId ?? latest.chatId);
    if (!latest || latest.channelType !== this.channelType || sourceChatId !== chatId) throw new Error('工具详情不存在或不属于当前群');
    let view = this.store.readView(id);
    if (version === 'open') {
      if (!this.store.hasMessage(id, messageId)) throw new Error('工具详情与当前消息不匹配');
    } else {
      if (!view || view.messageId !== messageId) throw new Error('工具详情与当前消息不匹配');
      if (view.version !== version) return; // Ignore delayed clicks from a snapshot already refreshed.
    }
    if (!view || action === 'refresh') {
      view = {
        version: crypto.randomBytes(4).toString('hex'),
        messageId: view?.messageId,
        replyToMessageId: view?.replyToMessageId ?? messageId,
        deliveryUuid: view?.deliveryUuid ?? crypto.randomUUID(),
        snapshot: latest,
        page: 0,
        cursors: [{ historyItemOffset: 0, historyToolCallOffset: 0 }],
      };
    } else if (action !== undefined) {
      const page = Number(action);
      if (!Number.isSafeInteger(page) || page < 0 || page >= view.cursors.length) throw new Error('工具详情页码无效');
      view.page = page;
    }
    const card = renderToolDetailsPage(id, view);
    // Persist the UUID before sending so a transport retry cannot create another detail card.
    if (!view.messageId) {
      this.store.saveView(id, view);
      view.messageId = await this.transport.reply(latest.chatId, view.replyToMessageId, card, view.deliveryUuid);
    } else {
      await this.transport.update(view.messageId, card);
    }
    this.store.saveView(id, view);
  }
}
