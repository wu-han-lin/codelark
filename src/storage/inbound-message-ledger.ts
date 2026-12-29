/**
 * Persisted ledger of processed Feishu inbound message IDs.
 *
 * Feishu may redeliver messages sent during a Bridge restart window several minutes later.
 * Keeping recently processed IDs on disk (2-hour retention, capped at 5000 entries) lets the
 * restarted receiver accept those late deliveries once without replaying messages the previous
 * process already handled.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODELARK_HOME } from '../configuration/paths.js';

const LEDGER_RETENTION_MS = 2 * 60 * 60_000;
const LEDGER_MAX_ENTRIES = 5000;

let cache: { file: string; entries: Map<string, number> } | null = null;

function ledgerPath(): string {
  return path.join(CODELARK_HOME, 'data', 'inbound-message-ledger.json');
}

function load(): Map<string, number> {
  const file = ledgerPath();
  if (cache?.file === file) return cache.entries;
  let entries = new Map<string, number>();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, number>;
    entries = new Map(Object.entries(parsed).filter(([, ts]) => typeof ts === 'number'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  cache = { file, entries };
  return entries;
}

function persist(entries: Map<string, number>): void {
  const file = ledgerPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
  fs.renameSync(temp, file);
}

export function hasRecordedInboundMessage(key: string, now = Date.now()): boolean {
  const ts = load().get(key);
  return ts !== undefined && now - ts <= LEDGER_RETENTION_MS;
}

export function recordInboundMessage(key: string, now = Date.now()): void {
  const entries = load();
  entries.set(key, now);
  for (const [entryKey, ts] of entries) {
    if (now - ts > LEDGER_RETENTION_MS) entries.delete(entryKey);
  }
  while (entries.size > LEDGER_MAX_ENTRIES) {
    const oldest = entries.keys().next().value as string;
    entries.delete(oldest);
  }
  persist(entries);
}

export function _testOnlyResetInboundMessageLedgerCache(): void {
  cache = null;
}
