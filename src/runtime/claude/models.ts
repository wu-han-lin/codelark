import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeModelSlugDiff,
  fetchUpstreamModelList,
  FileBackedCache,
  formatModelSyncSummary,
  recordRuntimeModelSyncResult,
  runModelSyncCommand,
  runSingleFlightModelSync,
  writeJsonFileAtomicAsync,
  type FetchLike,
  type ModelCatalogSyncResult,
  type ModelCatalogSyncTrigger,
  type SyncCommandRunner,
} from '../model-sync.js';

export interface CachedClaudeModel {
  slug: string;
  displayName: string;
  group?: string;
  featured?: boolean;
}

const BUILTIN_CLAUDE_MODEL_ALIASES: readonly CachedClaudeModel[] = [
  { slug: 'opus', displayName: 'Claude Opus（默认最新）', featured: true },
  { slug: 'sonnet', displayName: 'Claude Sonnet（默认最新）', featured: true },
  { slug: 'haiku', displayName: 'Claude Haiku（默认最新）', featured: true },
  { slug: 'fable', displayName: 'Claude Fable（默认最新）', featured: true },
];

export function resolveClaudeConfigDir(): string {
  const explicitConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (explicitConfigDir) return explicitConfigDir;
  const claudeHome = process.env.CODELARK_CLAUDE_HOME?.trim() || os.homedir();
  return path.join(claudeHome, '.claude');
}

export function resolveClaudeModelsCachePath(): string {
  return process.env.CODELARK_CLAUDE_MODELS_CACHE_PATH?.trim()
    || process.env.CODELARK_CLAUDE_MODELS_FILE?.trim()
    || path.join(resolveClaudeConfigDir(), 'models_cache.json');
}

export function resolveClaudeSettingsPath(): string {
  return path.join(resolveClaudeConfigDir(), 'settings.json');
}

interface RawClaudeModelEntry {
  slug?: unknown;
  id?: unknown;
  model?: unknown;
  display_name?: unknown;
  displayName?: unknown;
  name?: unknown;
  label?: unknown;
  visibility?: unknown;
  group?: unknown;
  category?: unknown;
  tab?: unknown;
  featured?: unknown;
}

function parseRawClaudeModelEntry(entry: unknown): CachedClaudeModel | null {
  if (typeof entry === 'string') {
    const slug = entry.trim();
    return slug ? { slug, displayName: slug } : null;
  }
  if (!entry || typeof entry !== 'object') return null;
  const raw = entry as RawClaudeModelEntry;
  if (typeof raw.visibility === 'string' && raw.visibility.trim().toLowerCase() === 'hide') {
    return null;
  }
  const slug = typeof raw.slug === 'string' && raw.slug.trim()
    ? raw.slug.trim()
    : typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : typeof raw.model === 'string' && raw.model.trim()
        ? raw.model.trim()
        : '';
  if (!slug) return null;
  const displayName = typeof raw.display_name === 'string' && raw.display_name.trim()
    ? raw.display_name.trim()
    : typeof raw.displayName === 'string' && raw.displayName.trim()
      ? raw.displayName.trim()
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
        : typeof raw.label === 'string' && raw.label.trim()
          ? raw.label.trim()
          : slug;
  const group = typeof raw.group === 'string' && raw.group.trim()
    ? raw.group.trim()
    : typeof raw.category === 'string' && raw.category.trim()
      ? raw.category.trim()
      : typeof raw.tab === 'string' && raw.tab.trim()
        ? raw.tab.trim()
        : undefined;
  return {
    slug,
    displayName,
    ...(group ? { group } : {}),
    ...(typeof raw.featured === 'boolean' ? { featured: raw.featured } : {}),
  };
}

const claudeModelsFileCache = new FileBackedCache<readonly CachedClaudeModel[]>();
const claudeSettingsFileCache = new FileBackedCache<RawClaudeSettings | null>();

function parseCachedClaudeModelsJson(raw: string): readonly CachedClaudeModel[] {
  const parsed = JSON.parse(raw) as unknown;
  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
      ? (parsed as { models: unknown[] }).models
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data)
        ? (parsed as { data: unknown[] }).data
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { modelPicker?: { options?: unknown } }).modelPicker?.options)
          ? (parsed as { modelPicker: { options: unknown[] } }).modelPicker.options
          : [];
  const seen = new Set<string>();
  const models: CachedClaudeModel[] = [];
  for (const item of items) {
    const normalized = parseRawClaudeModelEntry(item);
    if (!normalized || seen.has(normalized.slug)) continue;
    seen.add(normalized.slug);
    models.push(normalized);
  }
  return models;
}

function parseClaudeSettingsJson(raw: string): RawClaudeSettings | null {
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === 'object' ? parsed as RawClaudeSettings : null;
}

export function clearClaudeModelCacheForTests(): void {
  claudeModelsFileCache.invalidate();
  claudeSettingsFileCache.invalidate();
}

export function listCachedClaudeModels(cachePath = resolveClaudeModelsCachePath()): CachedClaudeModel[] {
  return claudeModelsFileCache.get(cachePath, parseCachedClaudeModelsJson, []).slice();
}

export async function warmClaudeModelsCache(options?: {
  cachePath?: string;
  settingsPath?: string;
}): Promise<CachedClaudeModel[]> {
  const cachePath = options?.cachePath || resolveClaudeModelsCachePath();
  const settingsPath = options?.settingsPath || resolveClaudeSettingsPath();
  await Promise.all([
    claudeModelsFileCache.refreshAsync(cachePath, parseCachedClaudeModelsJson, []),
    claudeSettingsFileCache.refreshAsync(settingsPath, parseClaudeSettingsJson, null),
  ]);
  return listSelectableClaudeModels({ cachePath, settingsPath });
}

interface RawClaudeSettings {
  model?: unknown;
  availableModels?: unknown;
  modelOverrides?: Record<string, unknown>;
  modelSettings?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

function readClaudeSettings(settingsPath = resolveClaudeSettingsPath()): RawClaudeSettings | null {
  return claudeSettingsFileCache.get(settingsPath, parseClaudeSettingsJson, null);
}

export function readConfiguredClaudeModel(settingsPath = resolveClaudeSettingsPath()): string | null {
  const settings = readClaudeSettings(settingsPath);
  if (!settings) return null;
  if (typeof settings.model === 'string' && settings.model.trim()) return settings.model.trim();
  const envModel = settings.env?.ANTHROPIC_MODEL;
  if (typeof envModel === 'string' && envModel.trim()) return envModel.trim();
  return null;
}

function collectModelsFromClaudeSettings(settings: RawClaudeSettings | null): CachedClaudeModel[] {
  if (!settings) return [];
  const seen = new Set<string>();
  const collected: CachedClaudeModel[] = [];
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const slug = raw.trim();
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    collected.push({ slug, displayName: slug });
  };
  push(settings.model);
  if (Array.isArray(settings.availableModels)) {
    for (const item of settings.availableModels) push(item);
  }
  if (settings.modelOverrides && typeof settings.modelOverrides === 'object') {
    for (const [alias, target] of Object.entries(settings.modelOverrides)) {
      push(alias);
      push(target);
    }
  }
  if (settings.modelSettings && typeof settings.modelSettings === 'object') {
    for (const key of Object.keys(settings.modelSettings)) push(key);
  }
  if (settings.env && typeof settings.env === 'object') {
    for (const key of [
      'ANTHROPIC_MODEL',
      'ANTHROPIC_DEFAULT_OPUS_MODEL',
      'ANTHROPIC_DEFAULT_SONNET_MODEL',
      'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    ]) {
      push(settings.env[key]);
    }
  }
  return collected;
}

/**
 * 聚合 Claude Code 可选模型目录：
 * - 优先读取显式缓存文件（CODELARK_CLAUDE_MODELS_CACHE_PATH / CODELARK_CLAUDE_MODELS_FILE / <claudeDir>/models_cache.json）
 * - 补充 <claudeDir>/settings.json 中声明的模型及内置别名
 * - 若既无缓存文件又无 settings.json 模型条目，返回空数组以无损降级为原输入框
 */
export function listSelectableClaudeModels(options?: {
  cachePath?: string;
  settingsPath?: string;
}): CachedClaudeModel[] {
  const cached = listCachedClaudeModels(options?.cachePath);
  const settingsModels = collectModelsFromClaudeSettings(readClaudeSettings(options?.settingsPath));
  if (cached.length === 0 && settingsModels.length === 0) return [];

  const seen = new Set<string>();
  const result: CachedClaudeModel[] = [];
  const append = (items: readonly CachedClaudeModel[]) => {
    for (const item of items) {
      if (seen.has(item.slug)) continue;
      seen.add(item.slug);
      result.push(item);
    }
  };
  append(cached);
  append(settingsModels);
  if (cached.length === 0) {
    append(BUILTIN_CLAUDE_MODEL_ALIASES);
  }
  return result;
}

interface ClaudeUpstreamConnection {
  baseUrl: string;
  apiKey?: string;
}

export function resolveClaudeUpstreamConnection(options: {
  settingsPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): ClaudeUpstreamConnection | null {
  const env = options.env || process.env;
  const settings = readClaudeSettings(options.settingsPath);
  const settingsEnv = settings?.env && typeof settings.env === 'object' ? settings.env : {};
  const pick = (key: string): string => {
    const fromSettings = settingsEnv[key];
    if (typeof fromSettings === 'string' && fromSettings.trim()) return fromSettings.trim();
    const fromEnv = env[key];
    return typeof fromEnv === 'string' && fromEnv.trim() ? fromEnv.trim() : '';
  };
  const apiKey = pick('ANTHROPIC_AUTH_TOKEN') || pick('ANTHROPIC_API_KEY') || undefined;
  const baseUrl = pick('ANTHROPIC_BASE_URL') || (apiKey ? 'https://api.anthropic.com' : '');
  if (!baseUrl) return null;
  return { baseUrl, ...(apiKey ? { apiKey } : {}) };
}

async function mergeClaudeModelsCacheAsync(
  cachePath: string,
  upstreamModels: ReadonlyArray<{ slug: string; displayName: string }>,
): Promise<void> {
  const existing = await claudeModelsFileCache.refreshAsync(cachePath, parseCachedClaudeModelsJson, []);
  const existingMap = new Map(existing.map((model) => [model.slug, model]));
  const merged: Array<Record<string, unknown>> = existing.map((model) => ({
    slug: model.slug,
    display_name: model.displayName,
    ...(model.group ? { group: model.group } : {}),
    ...(typeof model.featured === 'boolean' ? { featured: model.featured } : {}),
  }));
  for (const item of upstreamModels) {
    if (existingMap.has(item.slug)) continue;
    existingMap.set(item.slug, item);
    merged.push({
      slug: item.slug,
      display_name: item.displayName || item.slug,
    });
  }
  await writeJsonFileAtomicAsync(cachePath, {
    fetched_at: new Date().toISOString(),
    models: merged,
  }, 0o644);
}

/** 主动同步 Claude Code 上游最新模型：优先运行 CODELARK_CLAUDE_MODELS_SYNC_COMMAND，否则直连 ANTHROPIC_BASE_URL/v1/models。 */
export async function syncClaudeModels(options: {
  cachePath?: string;
  settingsPath?: string;
  env?: NodeJS.ProcessEnv;
  syncCommand?: string;
  runCommand?: SyncCommandRunner;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  trigger?: ModelCatalogSyncTrigger;
  recordState?: boolean;
  stateFilePath?: string;
} = {}): Promise<ModelCatalogSyncResult<CachedClaudeModel>> {
  const env = options.env || process.env;
  const cachePath = options.cachePath || resolveClaudeModelsCachePath();
  const settingsPath = options.settingsPath || resolveClaudeSettingsPath();
  const trigger: ModelCatalogSyncTrigger = options.trigger || 'manual';
  const finalize = async (result: ModelCatalogSyncResult<CachedClaudeModel>): Promise<ModelCatalogSyncResult<CachedClaudeModel>> => {
    const syncedAt = new Date().toISOString();
    const enriched: ModelCatalogSyncResult<CachedClaudeModel> = { ...result, trigger, syncedAt };
    if (options.recordState !== false) {
      await recordRuntimeModelSyncResult({
        runtime: 'claude',
        cachePath,
        trigger,
        result: enriched,
        syncedAt,
        stateFilePath: options.stateFilePath,
        env,
      });
    }
    return enriched;
  };

  return runSingleFlightModelSync(`claude:${path.resolve(cachePath)}`, async () => {
    const beforeModels = await warmClaudeModelsCache({ cachePath, settingsPath });
    const beforeSlugs = beforeModels.map((model) => model.slug);
    const syncCommand = (options.syncCommand ?? env.CODELARK_CLAUDE_MODELS_SYNC_COMMAND ?? '').trim();

    if (syncCommand) {
      try {
        const runner = options.runCommand || runModelSyncCommand;
        await runner(syncCommand, {
          ...env,
          CODELARK_CLAUDE_MODELS_CACHE_PATH: cachePath,
        }, options.timeoutMs ?? 15_000);
        const afterModels = await warmClaudeModelsCache({ cachePath, settingsPath });
        const { addedSlugs, removedSlugs } = computeModelSlugDiff(beforeSlugs, afterModels.map((model) => model.slug));
        return finalize({
          ok: true,
          source: 'command',
          models: afterModels,
          totalCount: afterModels.length,
          addedSlugs,
          removedSlugs,
          summary: formatModelSyncSummary({ runtimeLabel: 'Claude Code', totalCount: afterModels.length, addedSlugs, removedSlugs }),
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return finalize({
          ok: false,
          source: 'command',
          models: beforeModels,
          totalCount: beforeModels.length,
          addedSlugs: [],
          removedSlugs: [],
          summary: `Claude Code 上游模型同步失败：${detail}`,
          error: detail,
        });
      }
    }

    const connection = resolveClaudeUpstreamConnection({ settingsPath, env });
    if (!connection) {
      const detail = '未找到 Claude Code 上游地址或凭据（请配置 ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY 或设置 CODELARK_CLAUDE_MODELS_SYNC_COMMAND）。';
      return finalize({
        ok: false,
        source: 'upstream',
        models: beforeModels,
        totalCount: beforeModels.length,
        addedSlugs: [],
        removedSlugs: [],
        summary: `Claude Code 上游模型同步失败：${detail}`,
        error: detail,
      });
    }

    try {
      const headers: Record<string, string> = { 'anthropic-version': '2023-06-01' };
      if (connection.apiKey) {
        headers.Authorization = `Bearer ${connection.apiKey}`;
        headers['x-api-key'] = connection.apiKey;
      }
      const upstream = await fetchUpstreamModelList({
        baseUrl: connection.baseUrl,
        headers,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
      });
      if (upstream.length === 0) {
        throw new Error(`上游 ${connection.baseUrl} 返回了空的可用模型列表。`);
      }
      await mergeClaudeModelsCacheAsync(cachePath, upstream);
      const afterModels = await warmClaudeModelsCache({ cachePath, settingsPath });
      const { addedSlugs, removedSlugs } = computeModelSlugDiff(beforeSlugs, afterModels.map((model) => model.slug));
      return finalize({
        ok: true,
        source: 'upstream',
        models: afterModels,
        totalCount: afterModels.length,
        addedSlugs,
        removedSlugs,
        summary: formatModelSyncSummary({ runtimeLabel: 'Claude Code', totalCount: afterModels.length, addedSlugs, removedSlugs }),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return finalize({
        ok: false,
        source: 'upstream',
        models: beforeModels,
        totalCount: beforeModels.length,
        addedSlugs: [],
        removedSlugs: [],
        summary: `Claude Code 上游模型同步失败：${detail}`,
        error: detail,
      });
    }
  });
}
