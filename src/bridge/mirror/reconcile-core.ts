import fs from 'node:fs';

import {
  advanceBridgeMirrorCursor,
  filterDuplicateAssistantEvents,
  reconcileBridgeMirrorCursor,
} from './cursor.js';
import type { BridgeMirrorRecord, MirrorJsonlSource } from '../../runtime/contracts.js';
import {
  resetMirrorReadState,
  type BridgeMirrorSubscription,
  type MirrorFileSnapshot,
} from './subscription-state.js';

/** Bridge 启动时首次恢复 Codex 记录只读文件尾部的初始窗口；不够覆盖时按 4 倍扩大，最终退回全量读取。 */
export const INITIAL_MIRROR_RECOVERY_TAIL_BYTES = 1 * 1024 * 1024;

/**
 * Bridge 重启后的首次恢复（订阅刚建立，尚未读过文件）避免同步读完上百 MB 的 Codex JSONL 卡住事件循环。
 * 记录签名只由行内容决定，与读取起点无关，因此尾部窗口满足以下条件时与全量读取结果一致：
 * - 包含最近一次 task_started（恢复运行中轮次与健康状态）；
 * - 已持久化游标时包含游标的最后一条签名（据此定位未投递记录）；
 * - 无游标时最早记录不晚于已投递水位 lastDeliveredAt（重启期间新增的轮次不会漏投）。
 * 不满足则把窗口扩大 4 倍，直至退回全量读取。
 */
function readInitialRecoveryDelta(
  subscription: BridgeMirrorSubscription,
  snapshot: MirrorFileSnapshot,
  source: MirrorJsonlSource,
) {
  const filePath = subscription.filePath!;
  const readFrom = (offset: number) => source.readDelta(filePath, offset, snapshot.size, '', null, [], subscription.threadId);
  const cursor = subscription.cursor;
  const tailEligible = subscription.fileIdentity === null
    && subscription.fileOffset === 0
    && source.runtime === 'codex'
    && source.readMode !== 'snapshot'
    && source.readModeForPath?.(filePath) !== 'snapshot'
    && (!cursor.initialized || Boolean(cursor.lastEventSignature));
  if (!tailEligible || snapshot.size <= INITIAL_MIRROR_RECOVERY_TAIL_BYTES) return readFrom(0);
  for (let tailBytes = INITIAL_MIRROR_RECOVERY_TAIL_BYTES; tailBytes < snapshot.size; tailBytes *= 4) {
    const offset = alignedLineStart(filePath, snapshot.size - tailBytes, snapshot.size);
    if (offset >= snapshot.size) continue;
    const delta = readFrom(offset);
    if (tailCoversRecovery(delta.records, subscription)) return delta;
  }
  return readFrom(0);
}

function tailCoversRecovery(records: BridgeMirrorRecord[], subscription: BridgeMirrorSubscription): boolean {
  if (!records.some((record) => record.type === 'task_started')) return false;
  const cursor = subscription.cursor;
  if (cursor.initialized) return records.some((record) => record.signature === cursor.lastEventSignature);
  if (!subscription.lastDeliveredAt) return true;
  const earliest = records.find((record) => Boolean(record.timestamp))?.timestamp;
  return Boolean(earliest && earliest <= subscription.lastDeliveredAt);
}

/** 返回 position 之后第一个完整行的起始偏移，保证从行边界开始解析。 */
function alignedLineStart(filePath: string, position: number, size: number): number {
  if (position <= 0) return 0;
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let cursor = position - 1;
    while (cursor < size) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, cursor);
      if (read <= 0) break;
      const newline = buffer.subarray(0, read).indexOf(0x0a);
      if (newline >= 0) return cursor + newline + 1;
      cursor += read;
    }
    return size;
  } finally {
    fs.closeSync(fd);
  }
}

export function statMirrorFile(filePath: string): MirrorFileSnapshot | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      identity: `${stat.dev}:${stat.ino}`,
    };
  } catch {
    return null;
  }
}

export function refreshMirrorSubscriptionSource(
  subscription: BridgeMirrorSubscription,
  filePath: string | null,
  reconciledAt: string,
): boolean {
  const filePathChanged = subscription.filePath !== filePath;
  subscription.filePath = filePath;
  subscription.status = filePath ? 'watching' : 'stale';
  if (filePathChanged) {
    subscription.dirty = true;
    resetMirrorReadState(subscription);
  }
  subscription.lastReconciledAt = reconciledAt;
  return filePathChanged;
}

export function markMirrorSnapshotMissing(subscription: BridgeMirrorSubscription): void {
  subscription.status = 'stale';
  subscription.dirty = true;
  resetMirrorReadState(subscription);
}

export function isMirrorSnapshotUnchanged(
  subscription: BridgeMirrorSubscription,
  snapshot: MirrorFileSnapshot,
): boolean {
  return !subscription.dirty
    && subscription.fileIdentity === snapshot.identity
    && subscription.fileSize === snapshot.size
    && subscription.fileMtimeMs === snapshot.mtimeMs;
}

export function readMirrorDeliverableRecords(
  subscription: BridgeMirrorSubscription,
  snapshot: MirrorFileSnapshot,
  source: MirrorJsonlSource,
) {
  let deliverableRecords: BridgeMirrorRecord[] = [];
  let unknownKinds: string[] = [];
  let recoveredStateRecords: BridgeMirrorRecord[] = [];
  let notificationRecoveryRecords: BridgeMirrorRecord[] | undefined;
  let reset = false;

  const requiresFullRecover = !subscription.cursor.initialized
    || source.readMode === 'snapshot'
    || source.readModeForPath?.(subscription.filePath!) === 'snapshot'
    || subscription.fileOffset === 0
    || (subscription.fileIdentity !== null && subscription.fileIdentity !== snapshot.identity)
    || (subscription.fileSize !== null && snapshot.size < subscription.fileOffset)
    || (
      subscription.fileSize !== null
      && snapshot.size === subscription.fileOffset
      && subscription.fileMtimeMs !== null
      && snapshot.mtimeMs !== subscription.fileMtimeMs
    );

  if (requiresFullRecover) {
    const previousCursor = subscription.cursor;
    const fullDelta = readInitialRecoveryDelta(subscription, snapshot, source);
    notificationRecoveryRecords = fullDelta.records;
    // A Cursor writer can expose an empty file between truncate and rewrite.
    // Preserve the last observed identity instead of turning the next snapshot
    // into a fresh history stream.
    const delta = source.runtime === 'cursor' && previousCursor.initialized && fullDelta.records.length === 0
      ? { nextCursor: previousCursor, deliverableRecords: [], reset: false }
      : reconcileBridgeMirrorCursor(
        subscription.cursor,
        fullDelta.records,
        source.runtime === 'cursor',
      );
    subscription.cursor = delta.nextCursor;
    reset = delta.reset || !previousCursor.initialized;
    // Cursor rewrites its snapshot transcript in place.  Signatures for an
    // already-delivered turn can therefore disappear or change across a
    // Bridge restart, and turn-id recovery alone may return that old turn plus
    // every later record.  The persisted delivery watermark is the durable
    // lower bound on recovery. A matching cursor already deduplicates by
    // identity (including CLI snapshots): its late results/terminal may
    // legitimately predate the last IM delivery and must not be discarded.
    const recoveryCandidates = !previousCursor.initialized && subscription.lastDeliveredAt
      ? fullDelta.records
      : delta.deliverableRecords;
    const initialRecoveryRecords = subscription.lastDeliveredAt
      && (!previousCursor.initialized || (source.runtime === 'cursor' && delta.reset))
      ? recoveryCandidates.filter((record) => (
          Boolean(record.timestamp) && record.timestamp > subscription.lastDeliveredAt!
        ))
      : recoveryCandidates;
    deliverableRecords = filterDuplicateAssistantEvents(previousCursor, initialRecoveryRecords);
    subscription.trailingText = '';
    subscription.fileOffset = snapshot.size;
    subscription.activeMirrorTurnId = fullDelta.nextTurnId;
    // 消息 cursor 只决定是否再次投递；恢复正在执行的轮次不能受它影响。
    if (fullDelta.nextTurnId) {
      recoveredStateRecords = fullDelta.records.filter((record) => record.turnId === fullDelta.nextTurnId);
    } else {
      const start = fullDelta.records.findLastIndex((record) => record.type === 'task_started');
      const terminal = fullDelta.records.findLast((record) => record.type === 'task_complete' || record.type === 'task_aborted');
      recoveredStateRecords = start >= 0 ? fullDelta.records.slice(start) : terminal ? [terminal] : [];
    }
    subscription.activeSpecialCallIds = new Set(fullDelta.nextSpecialCallIds);
    unknownKinds = fullDelta.unknownKinds;
  } else if (snapshot.size > subscription.fileOffset || subscription.trailingText) {
    const previousCursor = subscription.cursor;
    const delta = source.readDelta(
      subscription.filePath!,
      subscription.fileOffset,
      snapshot.size,
      subscription.trailingText,
      subscription.activeMirrorTurnId,
      subscription.activeSpecialCallIds,
      subscription.threadId,
    );
    deliverableRecords = filterDuplicateAssistantEvents(previousCursor, delta.records);
    subscription.cursor = advanceBridgeMirrorCursor(subscription.cursor, delta.records);
    subscription.trailingText = delta.trailingText;
    subscription.fileOffset = delta.nextOffset;
    subscription.activeMirrorTurnId = delta.nextTurnId;
    subscription.activeSpecialCallIds = new Set(delta.nextSpecialCallIds);
    unknownKinds = delta.unknownKinds;
  }

  subscription.fileSize = snapshot.size;
  subscription.fileMtimeMs = snapshot.mtimeMs;
  subscription.fileIdentity = snapshot.identity;
  subscription.dirty = false;

  if (source.readSupplementalDelta) {
    const supplemental = source.readSupplementalDelta(
      subscription.filePath!,
      subscription.supplementalOffset,
      subscription.supplementalTrailingText,
      latestMirrorTimestamp(subscription),
      subscription.activeMirrorTurnId,
    );
    subscription.supplementalOffset = supplemental.nextOffset;
    subscription.supplementalTrailingText = supplemental.trailingText;
    deliverableRecords.push(...supplemental.records);
  }

  return {
    records: deliverableRecords,
    reset,
    recoveredStateRecords,
    notificationRecoveryRecords,
    unknownKinds,
  };
}

function latestMirrorTimestamp(subscription: BridgeMirrorSubscription): string | null {
  const timestamps = [subscription.cursor.lastEventTimestamp, subscription.lastDeliveredAt]
    .filter((value): value is string => Boolean(value));
  return timestamps.sort().at(-1) || null;
}
