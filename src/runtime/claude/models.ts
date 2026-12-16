import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  display_name?: unknown;
  displayName?: unknown;
  name?: unknown;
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
      : '';
  if (!slug) return null;
  const displayName = typeof raw.display_name === 'string' && raw.display_name.trim()
    ? raw.display_name.trim()
    : typeof raw.displayName === 'string' && raw.displayName.trim()
      ? raw.displayName.trim()
      : typeof raw.name === 'string' && raw.name.trim()
        ? raw.name.trim()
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

export function listCachedClaudeModels(cachePath = resolveClaudeModelsCachePath()): CachedClaudeModel[] {
  try {
    const raw = fs.readFileSync(cachePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
        ? (parsed as { models: unknown[] }).models
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data)
          ? (parsed as { data: unknown[] }).data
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
  } catch {
    return [];
  }
}

interface RawClaudeSettings {
  model?: unknown;
  availableModels?: unknown;
  modelOverrides?: Record<string, unknown>;
  modelSettings?: Record<string, unknown>;
  env?: Record<string, unknown>;
}

function readClaudeSettings(settingsPath = resolveClaudeSettingsPath()): RawClaudeSettings | null {
  try {
    const raw = fs.readFileSync(settingsPath, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as RawClaudeSettings : null;
  } catch {
    return null;
  }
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
