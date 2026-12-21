import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface UpstreamModelItem {
  slug: string;
  displayName: string;
}

export interface ModelCatalogSyncResult<TModel extends { slug: string }> {
  ok: boolean;
  source: 'command' | 'upstream';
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
    const preview = options.addedSlugs.slice(0, 4).join('、');
    const suffix = options.addedSlugs.length > 4 ? ` 等 ${options.addedSlugs.length} 项` : '';
    parts.push(`新增 ${options.addedSlugs.length} 项（${preview}${suffix}）`);
  }
  if (options.removedSlugs.length > 0) {
    parts.push(`移除 ${options.removedSlugs.length} 项`);
  }
  if (parts.length === 0) {
    return `已同步 ${options.runtimeLabel} 上游模型，当前已是最新（共 ${options.totalCount} 项）。`;
  }
  return `已同步 ${options.runtimeLabel} 上游模型（共 ${options.totalCount} 项）：${parts.join('，')}。`;
}
