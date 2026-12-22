import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type ModelCatalogSyncRuntime = 'codex' | 'claude';
export type ModelCatalogSyncTrigger = 'manual' | 'scheduled';

export interface UpstreamModelItem {
  slug: string;
  displayName: string;
}

export interface ModelSyncChangeRecord {
  syncedAt: string;
  source: 'command' | 'upstream';
  trigger: ModelCatalogSyncTrigger;
  totalCount: number;
  addedSlugs: string[];
  removedSlugs: string[];
}

export interface RuntimeModelSyncState {
  runtime: ModelCatalogSyncRuntime;
  cachePath?: string;
  lastAttemptAt: string;
  lastSuccessAt?: string;
  lastSource?: 'command' | 'upstream';
  lastTrigger?: ModelCatalogSyncTrigger;
  lastTotalCount?: number;
  lastAddedSlugs: string[];
  lastRemovedSlugs: string[];
  lastError?: string;
  lastChange?: ModelSyncChangeRecord;
  history: ModelSyncChangeRecord[];
}

export interface ModelCatalogSyncResult<TModel extends { slug: string }> {
  ok: boolean;
  source: 'command' | 'upstream';
  trigger?: ModelCatalogSyncTrigger;
  syncedAt?: string;
  models: TModel[];
  totalCount: number;
  addedSlugs: string[];
  removedSlugs: string[];
  summary: string;
  error?: string;
}

export type SyncCommandRunner = (
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

export type FetchLike = typeof fetch;

const DEFAULT_SYNC_COMMAND_TIMEOUT_MS = 15_000;
const DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS = 8_000;
export const DEFAULT_MODEL_CATALOG_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const MIN_MODEL_CATALOG_SYNC_INTERVAL_MS = 60_000;
const MAX_MODEL_SYNC_HISTORY = 8;
const MAX_FILE_CACHE_ENTRIES = 64;

interface FileCacheEntry<T> {
  signature: string;
  value: T;
}

function buildStatSignature(stat: fs.BigIntStats): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * 按文件 stat 签名（ino/size/mtimeNs/ctimeNs）缓存解析结果，避免每次渲染卡片重复读盘与 JSON.parse。
 * 变更检测通过纳秒级 stat 完成，支持异步预热与同步 O(1) 读取。
 */
export class FileBackedCache<T> {
  private readonly entries = new Map<string, FileCacheEntry<T>>();

  private remember(key: string, signature: string, value: T): void {
    if (!this.entries.has(key) && this.entries.size >= MAX_FILE_CACHE_ENTRIES) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(key, { signature, value });
  }

  get(filePath: string, parse: (raw: string) => T, missingValue: T): T {
    const key = path.resolve(filePath);
    let stat: fs.BigIntStats;
    try {
      stat = fs.statSync(key, { bigint: true });
    } catch {
      this.entries.delete(key);
      return missingValue;
    }
    const signature = buildStatSignature(stat);
    const cached = this.entries.get(key);
    if (cached && cached.signature === signature) {
      return cached.value;
    }
    try {
      const raw = fs.readFileSync(key, 'utf-8');
      const parsed = parse(raw);
      this.remember(key, signature, parsed);
      return parsed;
    } catch {
      this.entries.delete(key);
      return missingValue;
    }
  }

  async refreshAsync(filePath: string, parse: (raw: string) => T, missingValue: T): Promise<T> {
    const key = path.resolve(filePath);
    let stat: fs.BigIntStats;
    try {
      stat = await fs.promises.stat(key, { bigint: true });
    } catch {
      this.entries.delete(key);
      return missingValue;
    }
    const signature = buildStatSignature(stat);
    const cached = this.entries.get(key);
    if (cached && cached.signature === signature) {
      return cached.value;
    }
    try {
      const raw = await fs.promises.readFile(key, 'utf-8');
      const parsed = parse(raw);
      this.remember(key, signature, parsed);
      return parsed;
    } catch {
      this.entries.delete(key);
      return missingValue;
    }
  }

  invalidate(filePath?: string): void {
    if (!filePath) {
      this.entries.clear();
      return;
    }
    this.entries.delete(path.resolve(filePath));
  }
}

export function getAutoModelSyncIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  if (env.CODELARK_DISABLE_AUTO_MODEL_SYNC === '1') return 0;
  const raw = env.CODELARK_MODEL_SYNC_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_MODEL_CATALOG_SYNC_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.max(MIN_MODEL_CATALOG_SYNC_INTERVAL_MS, Math.round(parsed));
}

export function resolveActiveCodelarkHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODELARK_HOME?.trim() || path.join(os.homedir(), '.codelark');
}

export function resolveModelSyncStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(resolveActiveCodelarkHome(env), 'data', 'model-sync-state.json');
}

const NON_CHAT_MODEL_KEYWORDS = [
  'image',
  'video',
  'audio',
  'realtime',
  'imagine',
  'embedding',
  'tts',
  'whisper',
  'moderation',
  'transcribe',
];

const NON_CHAT_MODEL_EXACT = new Set([
  'tab_flash_lite_preview',
  'gemini-pro-agent',
  'codex-auto-review',
]);

export function isSupportedChatModelSlug(slug: string): boolean {
  const lower = slug.trim().toLowerCase();
  if (!lower || NON_CHAT_MODEL_EXACT.has(lower)) return false;
  return !NON_CHAT_MODEL_KEYWORDS.some((keyword) => lower.includes(keyword));
}

export function buildModelsEndpointUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/u, '');
  if (!normalized) throw new Error('上游 base_url 为空。');
  if (/\/models$/iu.test(normalized)) return normalized;
  if (/\/v\d+$/iu.test(normalized)) return `${normalized}/models`;
  return `${normalized}/v1/models`;
}

export function runModelSyncCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = DEFAULT_SYNC_COMMAND_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const shell = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/bash');
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command];
    const child = spawn(shell, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`同步命令超时（>${Math.round(timeoutMs / 1000)}s）`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 64_000) stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 16_000) stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = (stderr || stdout).trim().slice(0, 300);
      reject(new Error(`同步命令退出码 ${code ?? 'unknown'}${detail ? `：${detail}` : ''}`));
    });
  });
}

export async function fetchUpstreamModelList(options: {
  baseUrl: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}): Promise<UpstreamModelItem[]> {
  const url = buildModelsEndpointUrl(options.baseUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).trim().slice(0, 200);
    throw new Error(`GET ${url} 返回 HTTP ${response.status}${body ? `：${body}` : ''}`);
  }
  const payload = await response.json() as unknown;
  const rawItems = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : payload && typeof payload === 'object' && Array.isArray((payload as { models?: unknown }).models)
        ? (payload as { models: unknown[] }).models
        : null;
  if (!rawItems) {
    throw new Error(`上游 ${url} 响应缺少模型列表（data / models）`);
  }
  const seen = new Set<string>();
  const models: UpstreamModelItem[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as { id?: unknown; slug?: unknown; display_name?: unknown; displayName?: unknown; name?: unknown };
    const slug = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : typeof raw.slug === 'string' && raw.slug.trim()
        ? raw.slug.trim()
        : '';
    if (!slug || seen.has(slug) || !isSupportedChatModelSlug(slug)) continue;
    seen.add(slug);
    const displayName = typeof raw.display_name === 'string' && raw.display_name.trim()
      ? raw.display_name.trim()
      : typeof raw.displayName === 'string' && raw.displayName.trim()
        ? raw.displayName.trim()
        : typeof raw.name === 'string' && raw.name.trim()
          ? raw.name.trim()
          : slug;
    models.push({ slug, displayName });
  }
  return models;
}

export function writeJsonFileAtomic(filePath: string, payload: unknown, mode = 0o644): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf-8', mode });
  fs.renameSync(tmpPath, filePath);
}

export async function writeJsonFileAtomicAsync(filePath: string, payload: unknown, mode = 0o644): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  await fs.promises.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf-8', mode });
  await fs.promises.rename(tmpPath, filePath);
}

interface PersistedModelSyncStore {
  runtimes: Partial<Record<ModelCatalogSyncRuntime, RuntimeModelSyncState>>;
}

const EMPTY_SYNC_STORE: PersistedModelSyncStore = { runtimes: {} };
const syncStateFileCache = new FileBackedCache<PersistedModelSyncStore>();
const inFlightModelSyncs = new Map<string, Promise<ModelCatalogSyncResult<{ slug: string }>>>();

function sanitizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeChangeRecord(raw: unknown): ModelSyncChangeRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const syncedAt = typeof record.syncedAt === 'string' && record.syncedAt.trim() ? record.syncedAt.trim() : '';
  if (!syncedAt) return undefined;
  const source = record.source === 'command' ? 'command' : 'upstream';
  const trigger: ModelCatalogSyncTrigger = record.trigger === 'scheduled' ? 'scheduled' : 'manual';
  const totalCount = typeof record.totalCount === 'number' && Number.isFinite(record.totalCount) ? record.totalCount : 0;
  return {
    syncedAt,
    source,
    trigger,
    totalCount,
    addedSlugs: sanitizeStringList(record.addedSlugs),
    removedSlugs: sanitizeStringList(record.removedSlugs),
  };
}

function normalizeRuntimeSyncState(
  runtime: ModelCatalogSyncRuntime,
  raw: unknown,
): RuntimeModelSyncState | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const lastAttemptAt = typeof record.lastAttemptAt === 'string' && record.lastAttemptAt.trim()
    ? record.lastAttemptAt.trim()
    : '';
  if (!lastAttemptAt) return null;
  const history = Array.isArray(record.history)
    ? record.history
      .map((item) => normalizeChangeRecord(item))
      .filter((item): item is ModelSyncChangeRecord => Boolean(item))
      .slice(0, MAX_MODEL_SYNC_HISTORY)
    : [];
  const lastChange = normalizeChangeRecord(record.lastChange) || history[0];
  return {
    runtime,
    ...(typeof record.cachePath === 'string' && record.cachePath.trim() ? { cachePath: record.cachePath.trim() } : {}),
    lastAttemptAt,
    ...(typeof record.lastSuccessAt === 'string' && record.lastSuccessAt.trim() ? { lastSuccessAt: record.lastSuccessAt.trim() } : {}),
    ...(record.lastSource === 'command' || record.lastSource === 'upstream' ? { lastSource: record.lastSource } : {}),
    ...(record.lastTrigger === 'manual' || record.lastTrigger === 'scheduled' ? { lastTrigger: record.lastTrigger } : {}),
    ...(typeof record.lastTotalCount === 'number' && Number.isFinite(record.lastTotalCount) ? { lastTotalCount: record.lastTotalCount } : {}),
    lastAddedSlugs: sanitizeStringList(record.lastAddedSlugs),
    lastRemovedSlugs: sanitizeStringList(record.lastRemovedSlugs),
    ...(typeof record.lastError === 'string' && record.lastError.trim() ? { lastError: record.lastError.trim() } : {}),
    ...(lastChange ? { lastChange } : {}),
    history,
  };
}

function parseSyncStore(raw: string): PersistedModelSyncStore {
  try {
    const parsed = JSON.parse(raw) as { runtimes?: Record<string, unknown> };
    if (!parsed || typeof parsed !== 'object' || !parsed.runtimes || typeof parsed.runtimes !== 'object') {
      return EMPTY_SYNC_STORE;
    }
    const runtimes: Partial<Record<ModelCatalogSyncRuntime, RuntimeModelSyncState>> = {};
    for (const runtime of ['codex', 'claude'] as const) {
      const normalized = normalizeRuntimeSyncState(runtime, parsed.runtimes[runtime]);
      if (normalized) runtimes[runtime] = normalized;
    }
    return { runtimes };
  } catch {
    return EMPTY_SYNC_STORE;
  }
}

/**
 * 读取指定 runtime 最近一次模型同步状态与变更历史；若传入 cachePath 则仅在缓存文件路径匹配时返回，
 * 避免切换上游目录或测试隔离时混入旧缓存文件的历史。
 */
export function readRuntimeModelSyncState(
  runtime: ModelCatalogSyncRuntime,
  options: { cachePath?: string; stateFilePath?: string; env?: NodeJS.ProcessEnv } = {},
): RuntimeModelSyncState | null {
  const stateFilePath = options.stateFilePath || resolveModelSyncStatePath(options.env);
  const store = syncStateFileCache.get(stateFilePath, parseSyncStore, EMPTY_SYNC_STORE);
  const state = store.runtimes[runtime];
  if (!state) return null;
  if (options.cachePath && state.cachePath && path.resolve(state.cachePath) !== path.resolve(options.cachePath)) {
    return null;
  }
  return state;
}

export async function recordRuntimeModelSyncResult<TModel extends { slug: string }>(options: {
  runtime: ModelCatalogSyncRuntime;
  cachePath: string;
  trigger: ModelCatalogSyncTrigger;
  result: ModelCatalogSyncResult<TModel>;
  syncedAt?: string;
  stateFilePath?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<RuntimeModelSyncState> {
  const stateFilePath = options.stateFilePath || resolveModelSyncStatePath(options.env);
  const resolvedCachePath = path.resolve(options.cachePath);
  const syncedAt = options.syncedAt || options.result.syncedAt || new Date().toISOString();
  const currentStore = syncStateFileCache.get(stateFilePath, parseSyncStore, EMPTY_SYNC_STORE);
  const prev = currentStore.runtimes[options.runtime];
  const sameCache = !prev?.cachePath || path.resolve(prev.cachePath) === resolvedCachePath;
  const baseHistory = sameCache && prev ? [...prev.history] : [];
  let lastChange = sameCache && prev ? prev.lastChange : undefined;

  let nextState: RuntimeModelSyncState;
  if (options.result.ok) {
    const hasDiff = options.result.addedSlugs.length > 0 || options.result.removedSlugs.length > 0;
    if (hasDiff) {
      const record: ModelSyncChangeRecord = {
        syncedAt,
        source: options.result.source,
        trigger: options.trigger,
        totalCount: options.result.totalCount,
        addedSlugs: [...options.result.addedSlugs],
        removedSlugs: [...options.result.removedSlugs],
      };
      lastChange = record;
      baseHistory.unshift(record);
    }
    nextState = {
      runtime: options.runtime,
      cachePath: resolvedCachePath,
      lastAttemptAt: syncedAt,
      lastSuccessAt: syncedAt,
      lastSource: options.result.source,
      lastTrigger: options.trigger,
      lastTotalCount: options.result.totalCount,
      lastAddedSlugs: [...options.result.addedSlugs],
      lastRemovedSlugs: [...options.result.removedSlugs],
      ...(lastChange ? { lastChange } : {}),
      history: baseHistory.slice(0, MAX_MODEL_SYNC_HISTORY),
    };
  } else {
    nextState = {
      runtime: options.runtime,
      cachePath: resolvedCachePath,
      lastAttemptAt: syncedAt,
      ...(sameCache && prev?.lastSuccessAt ? { lastSuccessAt: prev.lastSuccessAt } : {}),
      ...(sameCache && prev?.lastSource ? { lastSource: prev.lastSource } : {}),
      lastTrigger: options.trigger,
      ...(sameCache && prev?.lastTotalCount !== undefined ? { lastTotalCount: prev.lastTotalCount } : {}),
      lastAddedSlugs: [],
      lastRemovedSlugs: [],
      lastError: options.result.error || options.result.summary,
      ...(lastChange ? { lastChange } : {}),
      history: baseHistory.slice(0, MAX_MODEL_SYNC_HISTORY),
    };
  }

  const nextStore: PersistedModelSyncStore = {
    runtimes: {
      ...currentStore.runtimes,
      [options.runtime]: nextState,
    },
  };
  try {
    await writeJsonFileAtomicAsync(stateFilePath, nextStore, 0o644);
    syncStateFileCache.invalidate(stateFilePath);
  } catch {
    // 持久化状态写入失败不应影响本次模型同步结果返回。
  }
  return nextState;
}

/** 对同一 (runtime, cachePath) 的并发同步请求做 single-flight 合并，避免重复触发上游拉取或子进程踩踏。 */
export function runSingleFlightModelSync<TModel extends { slug: string }>(
  key: string,
  task: () => Promise<ModelCatalogSyncResult<TModel>>,
): Promise<ModelCatalogSyncResult<TModel>> {
  const existing = inFlightModelSyncs.get(key) as Promise<ModelCatalogSyncResult<TModel>> | undefined;
  if (existing) return existing;
  const promise = task().finally(() => {
    if (inFlightModelSyncs.get(key) === promise) {
      inFlightModelSyncs.delete(key);
    }
  });
  inFlightModelSyncs.set(key, promise as Promise<ModelCatalogSyncResult<{ slug: string }>>);
  return promise;
}

export function clearModelSyncStateCacheForTests(): void {
  syncStateFileCache.invalidate();
  inFlightModelSyncs.clear();
}

export function formatModelSyncTimestamp(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function readFileModifiedIso(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath);
    return Number.isFinite(stat.mtimeMs) ? new Date(stat.mtimeMs).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

export function computeModelSlugDiff(
  beforeSlugs: readonly string[],
  afterSlugs: readonly string[],
): { addedSlugs: string[]; removedSlugs: string[] } {
  const beforeSet = new Set(beforeSlugs);
  const afterSet = new Set(afterSlugs);
  return {
    addedSlugs: afterSlugs.filter((slug) => !beforeSet.has(slug)),
    removedSlugs: beforeSlugs.filter((slug) => !afterSet.has(slug)),
  };
}

export function formatModelSyncSummary(options: {
  runtimeLabel: string;
  totalCount: number;
  addedSlugs: readonly string[];
  removedSlugs: readonly string[];
}): string {
  const parts: string[] = [];
  if (options.addedSlugs.length > 0) {
    const preview = options.addedSlugs.slice(0, 20).join('、');
    const suffix = options.addedSlugs.length > 20 ? ` 等 ${options.addedSlugs.length} 项` : '';
    parts.push(`新增 ${options.addedSlugs.length} 项（${preview}${suffix}）`);
  }
  if (options.removedSlugs.length > 0) {
    const preview = options.removedSlugs.slice(0, 10).join('、');
    const suffix = options.removedSlugs.length > 10 ? ` 等 ${options.removedSlugs.length} 项` : '';
    parts.push(`移除 ${options.removedSlugs.length} 项（${preview}${suffix}）`);
  }
  if (parts.length === 0) {
    return `已同步 ${options.runtimeLabel} 上游模型，当前已是最新（共 ${options.totalCount} 项）。`;
  }
  return `已同步 ${options.runtimeLabel} 上游模型（共 ${options.totalCount} 项）：${parts.join('，')}。`;
}
