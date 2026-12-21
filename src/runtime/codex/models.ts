import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeModelSlugDiff,
  fetchUpstreamModelList,
  formatModelSyncSummary,
  runModelSyncCommand,
  writeJsonFileAtomic,
  type FetchLike,
  type ModelCatalogSyncResult,
  type SyncCommandRunner,
} from '../model-sync.js';

export interface CachedCodexModel {
  slug: string;
  displayName: string;
  visibility: string;
  supportedInApi: boolean;
  group?: string;
  featured?: boolean;
}

const DEFAULT_CODEX_HOME = path.join(os.homedir(), '.codex');
export const CODEX_HOME = process.env.CODEX_HOME || DEFAULT_CODEX_HOME;
export const DEFAULT_CODEX_CONFIG_PATH = path.join(CODEX_HOME, 'config.toml');

function activeCodexHome(): string {
  return process.env.CODEX_HOME?.trim() || DEFAULT_CODEX_HOME;
}

function activeCodexModelsCachePath(): string {
  return process.env.CODELARK_CODEX_MODELS_CACHE_PATH?.trim()
    || path.join(activeCodexHome(), 'models_cache.json');
}

interface RawModelsCache {
  models?: Array<{
    slug?: unknown;
    display_name?: unknown;
    visibility?: unknown;
    supported_in_api?: unknown;
    group?: unknown;
    category?: unknown;
    tab?: unknown;
    featured?: unknown;
  }>;
}

export const DEFAULT_CODEX_MODELS_CACHE_PATH = path.join(CODEX_HOME, 'models_cache.json');

export function readConfiguredCodexModel(configPath = path.join(activeCodexHome(), 'config.toml')): string | null {
  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    let inSection = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        inSection = true;
        continue;
      }
      if (inSection) continue;
      const match = trimmed.match(/^model\s*=\s*["']([^"']+)["']/);
      if (match?.[1]) {
        return match[1].trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function listCachedCodexModels(cachePath = activeCodexModelsCachePath()): CachedCodexModel[] {
  try {
    const raw = fs.readFileSync(cachePath, 'utf-8');
    const parsed = JSON.parse(raw) as RawModelsCache;
    if (!Array.isArray(parsed.models)) return [];

    const seen = new Set<string>();
    const models: CachedCodexModel[] = [];
    for (const model of parsed.models) {
      if (typeof model?.slug !== 'string' || !model.slug.trim()) continue;
      const slug = model.slug.trim();
      if (seen.has(slug)) continue;
      seen.add(slug);
      const rawGroup = typeof model.group === 'string'
        ? model.group.trim()
        : typeof model.category === 'string'
          ? model.category.trim()
          : typeof model.tab === 'string'
            ? model.tab.trim()
            : '';
      models.push({
        slug,
        displayName: typeof model.display_name === 'string' && model.display_name.trim()
          ? model.display_name.trim()
          : slug,
        visibility: typeof model.visibility === 'string' && model.visibility.trim()
          ? model.visibility.trim()
          : 'list',
        supportedInApi: model.supported_in_api === true,
        ...(rawGroup ? { group: rawGroup } : {}),
        ...(typeof model.featured === 'boolean' ? { featured: model.featured } : {}),
      });
    }
    return models;
  } catch {
    return [];
  }
}

export function listSelectableCodexModels(cachePath = activeCodexModelsCachePath()): CachedCodexModel[] {
  return listCachedCodexModels(cachePath).filter((model) => model.visibility !== 'hide');
}

export function findSelectableCodexModel(
  slug: string,
  cachePath = activeCodexModelsCachePath(),
): CachedCodexModel | null {
  const normalized = slug.trim();
  if (!normalized) return null;
  return listSelectableCodexModels(cachePath).find((model) => model.slug === normalized) || null;
}

export function isCliOnlyCodexModel(model: Pick<CachedCodexModel, 'supportedInApi'> | null | undefined): boolean {
  return !!model && model.supportedInApi === false;
}

interface CodexUpstreamConnection {
  baseUrl: string;
  apiKey?: string;
}

function parseTomlQuotedValue(raw: string): string | null {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(?:"([^"]+)"|'([^']+)')/u);
  return (match?.[1] || match?.[2] || '').trim() || null;
}

/** 从 CODEX_HOME/config.toml、auth.json 与环境变量解析上游 /v1/models 地址和密钥。 */
export function resolveCodexUpstreamConnection(options: {
  configPath?: string;
  authPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): CodexUpstreamConnection | null {
  const env = options.env || process.env;
  const codexHome = env.CODEX_HOME?.trim() || DEFAULT_CODEX_HOME;
  const configPath = options.configPath || path.join(codexHome, 'config.toml');
  const authPath = options.authPath || path.join(codexHome, 'auth.json');

  let selectedProvider = '';
  let topBaseUrl = '';
  const providerBaseUrls = new Map<string, string>();
  const providerEnvKeys = new Map<string, string>();

  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    let currentSection = '';
    for (const line of raw.split(/\r?\n/u)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/u);
      if (sectionMatch) {
        currentSection = sectionMatch[1]!.trim();
        continue;
      }
      const kvMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/u);
      if (!kvMatch) continue;
      const key = kvMatch[1]!;
      const value = parseTomlQuotedValue(kvMatch[2]!);
      if (!value) continue;
      if (!currentSection) {
        if (key === 'model_provider') selectedProvider = value;
        else if (key === 'openai_base_url') topBaseUrl = value;
        continue;
      }
      const providerSection = currentSection.match(/^model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/u);
      const providerName = providerSection?.[1] || providerSection?.[2] || providerSection?.[3];
      if (!providerName) continue;
      if (key === 'base_url') providerBaseUrls.set(providerName, value);
      else if (key === 'env_key') providerEnvKeys.set(providerName, value);
    }
  } catch {
    // config.toml 不存在或不可读时继续尝试环境变量与 auth.json。
  }

  let authApiKey = '';
  try {
    const rawAuth = JSON.parse(fs.readFileSync(authPath, 'utf-8')) as {
      OPENAI_API_KEY?: unknown;
      access_token?: unknown;
      tokens?: { access_token?: unknown };
    };
    const candidate = rawAuth.OPENAI_API_KEY || rawAuth.tokens?.access_token || rawAuth.access_token;
    if (typeof candidate === 'string' && candidate.trim()) authApiKey = candidate.trim();
  } catch {
    // auth.json 不存在时忽略。
  }

  const providerEnvKeyName = selectedProvider ? providerEnvKeys.get(selectedProvider) : undefined;
  const envKeyFromProvider = providerEnvKeyName ? (env[providerEnvKeyName]?.trim() || '') : '';
  const apiKey = envKeyFromProvider || authApiKey || env.OPENAI_API_KEY?.trim() || undefined;

  const configuredBaseUrl =
    (selectedProvider ? providerBaseUrls.get(selectedProvider) : undefined)
    || topBaseUrl
    || env.OPENAI_BASE_URL?.trim()
    || (apiKey ? 'https://api.openai.com/v1' : '');

  if (!configuredBaseUrl) return null;
  return { baseUrl: configuredBaseUrl, ...(apiKey ? { apiKey } : {}) };
}

function pickCodexCacheTemplate(models: Array<Record<string, unknown>>): Record<string, unknown> | null {
  const preferred = models.find((model) => model.slug === 'gpt-6.2-astra');
  if (preferred) return preferred;
  let best: Record<string, unknown> | null = null;
  let bestLen = -1;
  for (const model of models) {
    const instructions = typeof model.base_instructions === 'string' ? model.base_instructions.length : 0;
    if (instructions > bestLen) {
      best = model;
      bestLen = instructions;
    }
  }
  return best;
}

function mergeCodexModelsCache(
  cachePath: string,
  upstreamModels: ReadonlyArray<{ slug: string; displayName: string }>,
): void {
  let cache: Record<string, unknown> = { models: [] };
  let existingModels: Array<Record<string, unknown>> = [];
  if (fs.existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        cache = { ...parsed };
        if (Array.isArray(parsed.models)) {
          existingModels = parsed.models.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'));
        }
      }
    } catch {
      cache = { models: [] };
      existingModels = [];
    }
  }

  const existingSlugs = new Set(
    existingModels
      .map((model) => (typeof model.slug === 'string' ? model.slug.trim() : ''))
      .filter(Boolean),
  );
  const template = pickCodexCacheTemplate(existingModels);
  const mergedModels = [...existingModels];

  for (const item of upstreamModels) {
    if (existingSlugs.has(item.slug)) continue;
    existingSlugs.add(item.slug);
    const entry: Record<string, unknown> = template ? structuredClone(template) : {};
    entry.slug = item.slug;
    entry.display_name = item.displayName || item.slug;
    entry.visibility = 'list';
    entry.supported_in_api = true;
    mergedModels.push(entry);
  }

  delete cache.sync_fingerprint;
  cache.fetched_at = new Date().toISOString();
  cache.models = mergedModels;
  writeJsonFileAtomic(cachePath, cache, 0o644);
}

/** 主动同步 Codex 上游最新模型：优先运行 CODELARK_CODEX_MODELS_SYNC_COMMAND，否则直连上游 /v1/models 原子合并写入缓存。 */
export async function syncCodexModels(options: {
  cachePath?: string;
  configPath?: string;
  authPath?: string;
  env?: NodeJS.ProcessEnv;
  syncCommand?: string;
  runCommand?: SyncCommandRunner;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
} = {}): Promise<ModelCatalogSyncResult<CachedCodexModel>> {
  const env = options.env || process.env;
  const codexHome = env.CODEX_HOME?.trim() || DEFAULT_CODEX_HOME;
  const cachePath = options.cachePath || env.CODELARK_CODEX_MODELS_CACHE_PATH?.trim() || path.join(codexHome, 'models_cache.json');
  const beforeModels = listSelectableCodexModels(cachePath);
  const beforeSlugs = beforeModels.map((model) => model.slug);
  const syncCommand = (options.syncCommand ?? env.CODELARK_CODEX_MODELS_SYNC_COMMAND ?? '').trim();

  if (syncCommand) {
    try {
      const runner = options.runCommand || runModelSyncCommand;
      await runner(syncCommand, {
        ...env,
        CODEX_HOME: codexHome,
        CODELARK_CODEX_MODELS_CACHE_PATH: cachePath,
      }, options.timeoutMs ?? 15_000);
      const afterModels = listSelectableCodexModels(cachePath);
      const { addedSlugs, removedSlugs } = computeModelSlugDiff(beforeSlugs, afterModels.map((model) => model.slug));
      return {
        ok: true,
        source: 'command',
        models: afterModels,
        totalCount: afterModels.length,
        addedSlugs,
        removedSlugs,
        summary: formatModelSyncSummary({ runtimeLabel: 'Codex', totalCount: afterModels.length, addedSlugs, removedSlugs }),
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        source: 'command',
        models: beforeModels,
        totalCount: beforeModels.length,
        addedSlugs: [],
        removedSlugs: [],
        summary: `Codex 上游模型同步失败：${detail}`,
        error: detail,
      };
    }
  }

  const connection = resolveCodexUpstreamConnection({
    configPath: options.configPath || path.join(codexHome, 'config.toml'),
    authPath: options.authPath || path.join(codexHome, 'auth.json'),
    env,
  });
  if (!connection) {
    const detail = '未找到 Codex 上游地址或凭据（请配置 config.toml / auth.json 或设置 CODELARK_CODEX_MODELS_SYNC_COMMAND）。';
    return {
      ok: false,
      source: 'upstream',
      models: beforeModels,
      totalCount: beforeModels.length,
      addedSlugs: [],
      removedSlugs: [],
      summary: `Codex 上游模型同步失败：${detail}`,
      error: detail,
    };
  }

  try {
    const upstream = await fetchUpstreamModelList({
      baseUrl: connection.baseUrl,
      headers: connection.apiKey ? { Authorization: `Bearer ${connection.apiKey}` } : undefined,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
    });
    if (upstream.length === 0) {
      throw new Error(`上游 ${connection.baseUrl} 返回了空的可用对话模型列表。`);
    }
    mergeCodexModelsCache(cachePath, upstream);
    const afterModels = listSelectableCodexModels(cachePath);
    const { addedSlugs, removedSlugs } = computeModelSlugDiff(beforeSlugs, afterModels.map((model) => model.slug));
    return {
      ok: true,
      source: 'upstream',
      models: afterModels,
      totalCount: afterModels.length,
      addedSlugs,
      removedSlugs,
      summary: formatModelSyncSummary({ runtimeLabel: 'Codex', totalCount: afterModels.length, addedSlugs, removedSlugs }),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      source: 'upstream',
      models: beforeModels,
      totalCount: beforeModels.length,
      addedSlugs: [],
      removedSlugs: [],
      summary: `Codex 上游模型同步失败：${detail}`,
      error: detail,
    };
  }
}
