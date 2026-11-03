import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODELARK_HOME } from '../configuration/paths.js';
import type { StreamingHistoryItem, ToolCallInfo } from '../domain/progress.js';

export interface ToolDetailsSnapshot {
  channelType: string;
  chatId: string;
  tools: ToolCallInfo[];
  history?: StreamingHistoryItem[];
  context?: StreamingHistoryItem[];
  updatedAt: number;
  status: 'running' | 'completed' | 'interrupted' | 'error';
}

export interface ToolDetailsCursor {
  historyItemOffset: number;
  historyToolCallOffset: number;
  historyTextOffset?: number;
}

export interface ToolDetailsView {
  version: string;
  messageId?: string;
  replyToMessageId: string;
  deliveryUuid: string;
  snapshot: ToolDetailsSnapshot;
  cursors: ToolDetailsCursor[];
  page: number;
}

export function toolDetailsId(channelType: string, chatId: string, streamKey: string): string {
  return crypto.createHash('sha256').update(JSON.stringify([channelType, chatId, streamKey])).digest('hex').slice(0, 32);
}

/** Separate live data from the reader's frozen snapshot so progress cannot move their page. */
export class ToolDetailsStore {
  constructor(private directory = path.join(CODELARK_HOME, 'data', 'tool-details')) {}

  private file(id: string, kind: string): string {
    if (!/^[a-f0-9]{32}$/u.test(id)) throw new Error('无效的工具详情标识');
    return path.join(this.directory, `${id}.${kind}.json`);
  }

  private read<T>(id: string, kind: string): T | null {
    let content: string;
    try { content = fs.readFileSync(this.file(id, kind), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    return JSON.parse(content) as T;
  }

  private write(id: string, kind: string, value: unknown): void {
    const target = this.file(id, kind);
    fs.mkdirSync(this.directory, { recursive: true });
    const temp = `${target}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temp, target);
  }

  readSnapshot(id: string): ToolDetailsSnapshot | null { return this.read(id, 'snapshot'); }
  saveSnapshot(id: string, snapshot: ToolDetailsSnapshot): void { this.write(id, 'snapshot', snapshot); }
  readView(id: string): ToolDetailsView | null { return this.read(id, 'view'); }
  saveView(id: string, view: ToolDetailsView): void { this.write(id, 'view', view); }
  bindMessage(id: string, messageId: string): void {
    const messages = this.read<string[]>(id, 'messages') ?? [];
    if (!messages.includes(messageId)) this.write(id, 'messages', [...messages, messageId]);
  }
  hasMessage(id: string, messageId: string): boolean {
    return this.read<string[]>(id, 'messages')?.includes(messageId) ?? false;
  }
}
