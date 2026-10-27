import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODELARK_HOME } from '../configuration/paths.js';
import type { HistoryForkSource } from '../domain/progress.js';

export interface CardForkCheckpoint extends HistoryForkSource {
  channelType: string;
  chatId: string;
  messageId: string;
}

function checkpointPath(channelType: string, chatId: string, messageId: string): string {
  const key = crypto.createHash('sha256').update(JSON.stringify([channelType, chatId, messageId])).digest('hex');
  return path.join(CODELARK_HOME, 'data', 'card-fork-checkpoints', `${key}.json`);
}

/** Only successfully sealed cards are eligible; streaming updates never advance this boundary. */
export function saveCardForkCheckpoint(checkpoint: CardForkCheckpoint): void {
  const target = checkpointPath(checkpoint.channelType, checkpoint.chatId, checkpoint.messageId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(checkpoint), { mode: 0o600 });
  fs.renameSync(temp, target);
}

export function readCardForkCheckpoint(channelType: string, chatId: string, messageId: string): CardForkCheckpoint | null {
  let raw: string;
  try { raw = fs.readFileSync(checkpointPath(channelType, chatId, messageId), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const checkpoint = JSON.parse(raw) as CardForkCheckpoint;
  if (checkpoint.channelType !== channelType || checkpoint.chatId !== chatId || checkpoint.messageId !== messageId
    || !checkpoint.sessionId || !checkpoint.threadId || typeof checkpoint.signature !== 'string' || !checkpoint.signature) {
    throw new Error('卡片分叉记录损坏，无法确定历史边界。');
  }
  return checkpoint;
}
