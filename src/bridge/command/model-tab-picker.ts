import { createConfigService } from '../../configuration/service.js';
import type { ConfigPath } from '../../configuration/fields.js';
import type {
  BridgeSession,
  ChannelAddress,
  OutboundCardActionButton,
  OutboundRichCard,
  OutboundRichCardSection,
} from '../../domain/index.js';
import {
  activeCodexModelsCachePath,
  listSelectableCodexModels,
  readConfiguredCodexModel,
  syncCodexModels,
} from '../../runtime/codex/models.js';
import {
  listSelectableClaudeModels,
  readConfiguredClaudeModel,
  resolveClaudeModelsCachePath,
  syncClaudeModels,
} from '../../runtime/claude/models.js';
import {
  formatModelSyncTimestamp,
  getAutoModelSyncIntervalMs,
  readFileModifiedIso,
  readRuntimeModelSyncState,
  type ModelCatalogSyncResult,
  type RuntimeModelSyncState,
} from '../../runtime/model-sync.js';
import { buildCommandCallbackData } from './callbacks.js';
import {
  MODEL_PICKER_CUSTOM_VALUE,
  SESSION_CONFIG_INHERIT_VALUE,
} from './global-settings.js';

export const MODEL_TAB_ARG = '--model-tab';
export const LEGACY_CODEX_MODEL_TAB_ARG = '--codex-model-tab';
export const MODEL_REFRESH_ARG = '--refresh';
export const MODEL_SYNC_ARG = '--sync';
export const MODEL_CHANGES_ARG = '--changes';
export const MODEL_RECENT_TAB_KEY = 'recent';
export { MODEL_PICKER_CUSTOM_VALUE };
export type { ModelCatalogSyncResult };
export const MODEL_TAB_MAX_OPTIONS = 36;

export type TabbedModelPickerRuntime = 'codex' | 'claude';

export interface PickerModelEntry {
  slug: string;
  displayName?: string;
  group?: string;
  featured?: boolean;
}

export interface ModelTabGroup {
  key: string;
  label: string;
  models: PickerModelEntry[];
}

export interface ModelTabArgResult {
  args: string;
  tab?: string;
  refresh: boolean;
  changes?: boolean;
  invalid: boolean;
}

export interface ModelTabPickerRequest {
  requested: boolean;
  tab?: string;
  refresh: boolean;
  changes?: boolean;
  invalid: boolean;
}

export interface RuntimeModelPickerSpec {
  runtime: TabbedModelPickerRuntime;
  settingKey: string;
  configPath: ConfigPath;
  formName: string;
  customFormName: string;
  runtimeLabel: string;
  defaultLabel: string;
  sessionLabel: string;
  globalLabel: string;
  listModels: () => PickerModelEntry[];
  syncModels: () => Promise<ModelCatalogSyncResult<PickerModelEntry>>;
  readFallbackDefaultModel: () => string | null;
  resolveCachePath: () => string;
}

export const RUNTIME_MODEL_PICKER_SPECS: Record<TabbedModelPickerRuntime, RuntimeModelPickerSpec> = {
  codex: {
    runtime: 'codex',
    settingKey: 'defaultModel',
    configPath: 'runtime.codex.model',
    formName: 'cdx_model',
    customFormName: 'cdx_model_custom',
    runtimeLabel: 'Codex',
    defaultLabel: '跟随 Codex 默认',
    sessionLabel: '模型 (runtime.codex.model)',
    globalLabel: '模型',
    listModels: () => listSelectableCodexModels(),
    syncModels: () => syncCodexModels(),
    readFallbackDefaultModel: () => readConfiguredCodexModel(),
    resolveCachePath: () => activeCodexModelsCachePath(),
  },
  claude: {
    runtime: 'claude',
    settingKey: 'claudeDefaultModel',
    configPath: 'runtime.claude.model',
    formName: 'cld_model',
    customFormName: 'cld_model_custom',
    runtimeLabel: 'Claude Code',
    defaultLabel: '跟随 Claude Code 默认',
    sessionLabel: '模型 (runtime.claude.model)',
    globalLabel: '模型',
    listModels: () => listSelectableClaudeModels(),
    syncModels: () => syncClaudeModels(),
    readFallbackDefaultModel: () => readConfiguredClaudeModel(),
    resolveCachePath: () => resolveClaudeModelsCachePath(),
  },
};

export function syncRuntimeModels(
  runtime: TabbedModelPickerRuntime,
): Promise<ModelCatalogSyncResult<PickerModelEntry>> {
  return RUNTIME_MODEL_PICKER_SPECS[runtime].syncModels();
}

export function readTabbedRuntimeSyncState(
  runtime: TabbedModelPickerRuntime,
): RuntimeModelSyncState | null {
  const spec = RUNTIME_MODEL_PICKER_SPECS[runtime];
  return readRuntimeModelSyncState(runtime, { cachePath: spec.resolveCachePath() });
}

export function resolvePostSyncRequestedTab(
  syncResult: ModelCatalogSyncResult<PickerModelEntry> | undefined,
  requestedTab?: string,
): string | undefined {
  if (syncResult?.ok && syncResult.addedSlugs.length > 0) {
    return MODEL_RECENT_TAB_KEY;
  }
  return requestedTab;
}

export function isTabbedModelPickerRuntime(value: string): value is TabbedModelPickerRuntime {
  return value === 'codex' || value === 'claude';
}

const VALID_TAB_KEY_PATTERN = /^[a-z0-9_-]{1,32}$/iu;

export function extractModelTabArg(args: string): ModelTabArgResult {
  const tokens = args.trim().split(/\s+/u).filter(Boolean);
  let tab: string | undefined;
  let refresh = false;
  let changes = false;
  let invalid = false;
  const remaining: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const lower = token.toLowerCase();
    if (lower === MODEL_REFRESH_ARG || lower === MODEL_SYNC_ARG) {
      refresh = true;
      continue;
    }
    if (lower === MODEL_CHANGES_ARG || lower === '--changelog' || lower === '--history') {
      changes = true;
      continue;
    }
    const inline = token.match(/^--(?:codex-)?model-tab=(.*)$/u);
    if (inline) {
      const candidate = (inline[1] || '').trim().toLowerCase();
      if (tab !== undefined || !VALID_TAB_KEY_PATTERN.test(candidate)) invalid = true;
      else tab = candidate;
      continue;
    }
    if (token === MODEL_TAB_ARG || token === LEGACY_CODEX_MODEL_TAB_ARG) {
      const candidate = (tokens[index + 1] || '').trim().toLowerCase();
      if (tab !== undefined || !VALID_TAB_KEY_PATTERN.test(candidate)) invalid = true;
      else tab = candidate;
      index += 1;
      continue;
    }
    remaining.push(token);
  }
  return {
    args: remaining.join(' '),
    ...(tab ? { tab } : {}),
    refresh,
    ...(changes ? { changes: true } : {}),
    invalid,
  };
}

export function parseModelTabPickerArgs(args: string): ModelTabPickerRequest {
  const parsed = extractModelTabArg(args);
  if (parsed.args) {
    return {
      requested: false,
      refresh: false,
      invalid: parsed.invalid || parsed.tab !== undefined || parsed.refresh || Boolean(parsed.changes),
    };
  }
  return {
    requested: true,
    ...(parsed.tab ? { tab: parsed.tab } : {}),
    refresh: parsed.refresh,
    ...(parsed.changes ? { changes: true } : {}),
    invalid: parsed.invalid,
  };
}

type ModelFamilyKey = 'claude' | 'gpt' | 'gemini' | 'grok' | 'other';

function classifyModelFamily(slug: string): ModelFamilyKey {
  const base = (slug.split('/').at(-1) || slug).trim().toLowerCase();
  if (/^(?:claude\b|claude-|sonnet$|opus$|haiku$|fable$)/u.test(base)) return 'claude';
  if (/^(?:gpt|o[1-9]|codex)/u.test(base)) return 'gpt';
  if (/^gemini/u.test(base)) return 'gemini';
  if (/^grok/u.test(base)) return 'grok';
  return 'other';
}

function normalizeCustomTabKey(label: string, fallbackIndex: number): string {
  const ascii = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 24);
  return ascii || 'group_' + String(fallbackIndex + 1);
}

function isFeaturedModel(model: PickerModelEntry): boolean {
  if (typeof model.featured === 'boolean') return model.featured;
  const display = model.displayName?.trim() || '';
  return Boolean(display && display !== model.slug.trim());
}

function pushChunkedTabGroups(
  groups: ModelTabGroup[],
  baseKey: string,
  baseLabel: string,
  models: PickerModelEntry[],
): void {
  if (models.length === 0) return;
  if (models.length <= MODEL_TAB_MAX_OPTIONS) {
    groups.push({ key: baseKey, label: baseLabel, models });
    return;
  }
  const chunkCount = Math.ceil(models.length / MODEL_TAB_MAX_OPTIONS);
  for (let index = 0; index < chunkCount; index += 1) {
    const slice = models.slice(
      index * MODEL_TAB_MAX_OPTIONS,
      (index + 1) * MODEL_TAB_MAX_OPTIONS,
    );
    groups.push({
      key: baseKey + '_' + String(index + 1),
      label: baseLabel + ' ' + String(index + 1),
      models: slice,
    });
  }
}

export function groupModelsByTab(
  models: readonly PickerModelEntry[],
  options?: { recentAddedSlugs?: readonly string[] },
): ModelTabGroup[] {
  if (models.length === 0) return [];
  const groups: ModelTabGroup[] = [];

  const featured = models.filter((model) => isFeaturedModel(model));
  if (featured.length > 0 && featured.length < models.length) {
    pushChunkedTabGroups(groups, 'featured', '常用', featured);
  }

  if (options?.recentAddedSlugs && options.recentAddedSlugs.length > 0) {
    const bySlug = new Map(models.map((model) => [model.slug, model]));
    const seenRecent = new Set<string>();
    const recentModels: PickerModelEntry[] = [];
    for (const slug of options.recentAddedSlugs) {
      const normalized = slug.trim();
      if (!normalized || seenRecent.has(normalized)) continue;
      const entry = bySlug.get(normalized);
      if (!entry) continue;
      seenRecent.add(normalized);
      recentModels.push(entry);
    }
    if (recentModels.length > 0 && recentModels.length < models.length) {
      groups.push({
        key: MODEL_RECENT_TAB_KEY,
        label: '最近新增',
        models: recentModels.slice(0, MODEL_TAB_MAX_OPTIONS),
      });
    }
  }

  const customGroups = new Map<string, PickerModelEntry[]>();
  const ungrouped: PickerModelEntry[] = [];
  for (const model of models) {
    const explicitGroup = model.group?.trim();
    if (explicitGroup) {
      const list = customGroups.get(explicitGroup) || [];
      list.push(model);
      customGroups.set(explicitGroup, list);
    } else {
      ungrouped.push(model);
    }
  }

  const usedKeys = new Set(groups.map((group) => group.key));
  let customIndex = 0;
  for (const [label, items] of customGroups.entries()) {
    let key = normalizeCustomTabKey(label, customIndex);
    while (usedKeys.has(key)) {
      customIndex += 1;
      key = key + '_' + String(customIndex);
    }
    usedKeys.add(key);
    customIndex += 1;
    pushChunkedTabGroups(groups, key, label, items);
  }

  const byFamily: Record<ModelFamilyKey, PickerModelEntry[]> = {
    claude: [],
    gpt: [],
    gemini: [],
    grok: [],
    other: [],
  };
  for (const model of ungrouped) {
    byFamily[classifyModelFamily(model.slug)].push(model);
  }

  const familyMeta: Array<[ModelFamilyKey, string]> = [
    ['claude', 'Claude'],
    ['gpt', 'GPT'],
    ['gemini', 'Gemini'],
    ['grok', 'Grok'],
    ['other', '其他'],
  ];
  for (const [key, label] of familyMeta) {
    pushChunkedTabGroups(groups, key, label, byFamily[key]);
  }
  return groups;
}

export function resolveModelTabGroup(
  groups: readonly ModelTabGroup[],
  selectedSlug?: string,
  requestedTab?: string,
): ModelTabGroup | undefined {
  if (groups.length === 0) return undefined;
  if (requestedTab) {
    const explicit = groups.find((group) => group.key === requestedTab);
    if (explicit) return explicit;
    if (requestedTab === MODEL_RECENT_TAB_KEY) {
      const firstChunk = groups.find((group) => group.key === `${MODEL_RECENT_TAB_KEY}_1`);
      if (firstChunk) return firstChunk;
    }
  }
  const normalized = selectedSlug?.trim();
  if (normalized) {
    const matched = groups.find((group) => group.models.some((model) => model.slug === normalized));
    if (matched) return matched;
  }
  return groups[0];
}

export function formatModelOptionText(model: PickerModelEntry): string {
  const slug = model.slug.trim();
  const display = (model.displayName || '').trim();
  if (!display || display === slug) return slug;
  const combined = display + ' · ' + slug;
  return combined.length <= 58 ? combined : slug;
}

export function buildModelTabButtons(options: {
  groups: readonly ModelTabGroup[];
  activeKey: string;
  tabCommand: (tabKey: string) => string;
  scopeSessionId?: string;
}): OutboundCardActionButton[] {
  if (options.groups.length <= 1) return [];
  return options.groups.map((group) => ({
    text: group.label + ' (' + String(group.models.length) + ')',
    type: group.key === options.activeKey ? 'primary' : 'default',
    callbackData: buildCommandCallbackData(options.tabCommand(group.key), options.scopeSessionId),
  }));
}

export function sessionRuntimeModelOverride(
  runtime: TabbedModelPickerRuntime,
  sessionId: string,
): string | undefined {
  const spec = RUNTIME_MODEL_PICKER_SPECS[runtime];
  const resolved = createConfigService({ migrate: false }).resolve(spec.configPath, {
    kind: 'session',
    sessionId,
  });
  return resolved.source === 'session' && typeof resolved.value === 'string' && resolved.value.trim()
    ? resolved.value.trim()
    : undefined;
}

function formatSlugListInline(slugs: readonly string[], limit: number, overflowHint?: string): string {
  const preview = slugs.slice(0, limit).map((slug) => `\`${slug}\``).join('、');
  if (slugs.length <= limit) return preview;
  const suffix = overflowHint ? ` 等共 ${slugs.length} 项（${overflowHint}）` : ` 等共 ${slugs.length} 项`;
  return `${preview}${suffix}`;
}

function formatAutoSyncCadence(): string {
  const intervalMs = getAutoModelSyncIntervalMs();
  if (intervalMs <= 0) return '';
  const minutes = Math.max(1, Math.round(intervalMs / 60_000));
  return `每 ${minutes} 分钟自动更新`;
}

function buildCacheSyncSubtitleTag(
  runtime: TabbedModelPickerRuntime,
  syncState: RuntimeModelSyncState | null,
): string {
  const syncedTs = formatModelSyncTimestamp(syncState?.lastSuccessAt);
  if (syncedTs) return `同步于 ${syncedTs}`;
  const fileTs = formatModelSyncTimestamp(readFileModifiedIso(RUNTIME_MODEL_PICKER_SPECS[runtime].resolveCachePath()));
  if (fileTs) return `本地缓存 ${fileTs}`;
  return '';
}

function buildModelSyncStatusSection(options: {
  runtime: TabbedModelPickerRuntime;
  totalCount: number;
  syncState: RuntimeModelSyncState | null;
  syncNotice?: string;
  syncResult?: ModelCatalogSyncResult<PickerModelEntry>;
  changesCommandHint?: string;
}): OutboundRichCardSection | null {
  const lines: string[] = [];
  const cadence = formatAutoSyncCadence();
  const state = options.syncState;
  const overflowHint = options.changesCommandHint ? `点「同步变更记录」或发 ${options.changesCommandHint} 查看全部` : undefined;

  if (options.syncResult && !options.syncResult.ok) {
    lines.push(`**本次同步失败**：${options.syncResult.error || options.syncResult.summary}`);
  }

  if (state?.lastSuccessAt) {
    const ts = formatModelSyncTimestamp(state.lastSuccessAt);
    const triggerText = state.lastTrigger === 'scheduled' ? '定时自动' : '手动';
    const deltaText = state.lastAddedSlugs.length > 0 || state.lastRemovedSlugs.length > 0
      ? [
          state.lastAddedSlugs.length > 0 ? `新增 ${state.lastAddedSlugs.length}` : '',
          state.lastRemovedSlugs.length > 0 ? `移除 ${state.lastRemovedSlugs.length}` : '',
        ].filter(Boolean).join(' / ')
      : '已是最新';
    const meta = [triggerText, deltaText, cadence].filter(Boolean).join(' · ');
    lines.push(`**最近同步**：${ts}（${meta}）`);
    if (state.lastError && (!options.syncResult || options.syncResult.ok)) {
      const failTs = formatModelSyncTimestamp(state.lastAttemptAt);
      lines.push(`**最近一次尝试失败**（${failTs}）：${state.lastError}`);
    }
  } else if (state?.lastError && (!options.syncResult || options.syncResult.ok)) {
    const failTs = formatModelSyncTimestamp(state.lastAttemptAt);
    lines.push(`**最近同步失败**（${failTs}）：${state.lastError}`);
  } else if (options.syncNotice && (!options.syncResult || options.syncResult.ok)) {
    lines.push(`**同步结果**：${options.syncNotice}`);
  } else if (cadence) {
    lines.push(`**模型目录缓存**：已内存缓存（共 ${options.totalCount} 项 · ${cadence}）`);
  }

  const change = state?.lastChange;
  if (change && (change.addedSlugs.length > 0 || change.removedSlugs.length > 0)) {
    const changeTs = formatModelSyncTimestamp(change.syncedAt);
    const sameAsLatest = state?.lastSuccessAt === change.syncedAt;
    if (!sameAsLatest && changeTs) {
      const changeTrigger = change.trigger === 'scheduled' ? '定时自动' : '手动';
      lines.push(`**上次模型变更**：${changeTs}（${changeTrigger}）`);
    }
    if (change.addedSlugs.length > 0) {
      lines.push(`**最近新增 (${change.addedSlugs.length})**：${formatSlugListInline(change.addedSlugs, 20, overflowHint)}`);
    }
    if (change.removedSlugs.length > 0) {
      lines.push(`**最近移除 (${change.removedSlugs.length})**：${formatSlugListInline(change.removedSlugs, 12, overflowHint)}`);
    }
  }

  if (lines.length === 0) return null;
  return { markdown: lines.join('\n') };
}

export function attachModelTabPickerToFormCard(options: {
  runtime: TabbedModelPickerRuntime;
  card: OutboundRichCard;
  target: 'session' | 'global';
  configuredSlug?: string;
  effectiveDefaultSlug?: string;
  overridden: boolean;
  requestedTab?: string;
  tabCommand: (tabKey: string) => string;
  refreshCommand?: (activeTabKey?: string) => string;
  syncNotice?: string;
  syncResult?: ModelCatalogSyncResult<PickerModelEntry>;
  syncState?: RuntimeModelSyncState | null;
  scopeSessionId?: string;
  models?: readonly PickerModelEntry[];
}): { card: OutboundRichCard; activeTabKey?: string; groups: ModelTabGroup[] } {
  const spec = RUNTIME_MODEL_PICKER_SPECS[options.runtime];
  const models = options.models ?? spec.listModels();
  const syncState = options.syncState !== undefined ? options.syncState : readTabbedRuntimeSyncState(options.runtime);
  const syncSection = buildModelSyncStatusSection({
    runtime: options.runtime,
    totalCount: models.length,
    syncState,
    syncNotice: options.syncNotice,
    syncResult: options.syncResult,
    changesCommandHint: `\`/model ${MODEL_CHANGES_ARG}\``,
  });
  const appendFormSyncControls = (
    card: OutboundRichCard,
    activeTabKey?: string,
  ): OutboundRichCard => {
    const nextSections = syncSection ? [...card.sections, syncSection] : card.sections;
    if (!card.form || !options.refreshCommand) {
      return syncSection ? { ...card, sections: nextSections } : card;
    }
    const syncAction: OutboundCardActionButton = {
      text: '同步上游模型',
      callbackData: buildCommandCallbackData(options.refreshCommand(activeTabKey), options.scopeSessionId),
    };
    const existingActions = card.form.controlBar?.actions || [];
    return {
      ...card,
      sections: nextSections,
      form: {
        ...card.form,
        controlBar: {
          ...card.form.controlBar,
          actions: [...existingActions, syncAction],
        },
      },
    };
  };
  if (models.length === 0 || !options.card.form) {
    return { card: appendFormSyncControls(options.card), groups: [] };
  }

  const recentAddedSlugs = syncState?.lastChange?.addedSlugs;
  const groups = groupModelsByTab(models, recentAddedSlugs?.length ? { recentAddedSlugs } : undefined);
  const effectiveDefault = options.effectiveDefaultSlug?.trim() || spec.readFallbackDefaultModel() || '';
  const configured = options.overridden ? (options.configuredSlug?.trim() || '') : '';
  const activeGroup = resolveModelTabGroup(groups, configured || effectiveDefault, options.requestedTab);
  if (!activeGroup) return { card: appendFormSyncControls(options.card), groups: [] };

  const matchedConfigured = configured
    ? models.find((model) => model.slug === configured)
    : undefined;
  const isCustom = options.overridden && Boolean(configured) && !matchedConfigured;
  const tabModels = [...activeGroup.models];
  if (matchedConfigured && !tabModels.some((model) => model.slug === matchedConfigured.slug)) {
    tabModels.unshift(matchedConfigured);
  }

  const defaultOption = options.target === 'session'
    ? {
        text: options.overridden
          ? '跟随上层配置'
          : effectiveDefault
            ? '跟随上层配置（当前：' + effectiveDefault + '）'
            : '跟随上层配置',
        callbackData: SESSION_CONFIG_INHERIT_VALUE,
      }
    : {
        text: effectiveDefault
          ? spec.defaultLabel + '（当前：' + effectiveDefault + '）'
          : spec.defaultLabel,
        callbackData: 'default',
      };

  const selectedCallbackData = !options.overridden
    ? defaultOption.callbackData
    : isCustom
      ? MODEL_PICKER_CUSTOM_VALUE
      : configured;

  const existingInput = options.card.form.extraInputs?.find((input) => input.elementId === spec.settingKey);
  const modelSelectLabel = existingInput?.label || (options.target === 'session' ? spec.sessionLabel : spec.globalLabel);
  const modelSelect = {
    elementId: spec.settingKey,
    formName: spec.formName,
    label: modelSelectLabel,
    placeholder: options.overridden ? (configured || defaultOption.text) : defaultOption.text,
    selectedCallbackData,
    options: [
      defaultOption,
      ...tabModels.map((model) => ({
        text: formatModelOptionText(model),
        callbackData: model.slug,
      })),
      { text: '自定义', callbackData: MODEL_PICKER_CUSTOM_VALUE },
    ],
  };

  const customInput = {
    elementId: spec.customFormName,
    formName: spec.customFormName,
    label: '自定义模型（slug）',
    placeholder: '选择「自定义」时填写模型 slug',
    defaultValue: isCustom ? configured : '',
  };

  const remainingSelects = (options.card.form.selects || []).filter((select) => select.elementId !== spec.settingKey);
  const remainingInputs = (options.card.form.extraInputs || []).filter(
    (input) => input.elementId !== spec.settingKey && input.elementId !== spec.customFormName,
  );
  const tabs = buildModelTabButtons({
    groups,
    activeKey: activeGroup.key,
    tabCommand: options.tabCommand,
    scopeSessionId: options.scopeSessionId,
  });

  return {
    activeTabKey: activeGroup.key,
    groups,
    card: appendFormSyncControls({
      ...options.card,
      ...(tabs.length > 0 ? { tabLabel: '模型分类', tabs } : {}),
      form: {
        ...options.card.form,
        selects: [modelSelect, ...remainingSelects],
        extraInputs: [customInput, ...remainingInputs],
      },
    }, activeGroup.key),
  };
}

function modelSelectionCommand(slug: string, runtime: TabbedModelPickerRuntime, crossRuntime: boolean): string {
  return crossRuntime ? '/model --runtime ' + runtime + ' ' + slug : '/model ' + slug;
}

export function buildRuntimeModelTabPickerCard(options: {
  runtime: TabbedModelPickerRuntime;
  session: BridgeSession;
  address: ChannelAddress;
  effectiveModel?: string;
  requestedTab?: string;
  scopeSessionId?: string;
  crossRuntime?: boolean;
  models?: readonly PickerModelEntry[];
  syncNotice?: string;
  syncResult?: ModelCatalogSyncResult<PickerModelEntry>;
  syncState?: RuntimeModelSyncState | null;
  extraFooter?: string[];
}): { card: OutboundRichCard; activeTabKey?: string; groups: ModelTabGroup[] } | null {
  const spec = RUNTIME_MODEL_PICKER_SPECS[options.runtime];
  const models = options.models ?? spec.listModels();
  if (models.length === 0) return null;

  const syncState = options.syncState !== undefined ? options.syncState : readTabbedRuntimeSyncState(options.runtime);
  const recentAddedSlugs = syncState?.lastChange?.addedSlugs;
  const groups = groupModelsByTab(models, recentAddedSlugs?.length ? { recentAddedSlugs } : undefined);
  const override = sessionRuntimeModelOverride(options.runtime, options.session.id);
  const activeGroup = resolveModelTabGroup(groups, override || options.effectiveModel, options.requestedTab);
  if (!activeGroup) return null;

  const scopeSessionId = options.scopeSessionId || options.session.id;
  const crossRuntime = Boolean(options.crossRuntime);
  const commandPrefix = crossRuntime ? '/model --runtime ' + options.runtime : '/model';
  const callback = (command: string) => buildCommandCallbackData(command, scopeSessionId);
  const defaultCallbackData = callback(modelSelectionCommand('default', options.runtime, crossRuntime));

  const tabModels = [...activeGroup.models];
  const matchedOverride = override ? models.find((model) => model.slug === override) : undefined;
  if (matchedOverride && !tabModels.some((model) => model.slug === matchedOverride.slug)) {
    tabModels.unshift(matchedOverride);
  }

  const selectedCallbackData = matchedOverride
    ? callback(modelSelectionCommand(matchedOverride.slug, options.runtime, crossRuntime))
    : !override
      ? defaultCallbackData
      : undefined;

  const tabs = buildModelTabButtons({
    groups,
    activeKey: activeGroup.key,
    tabCommand: (tabKey) => commandPrefix + ' ' + MODEL_TAB_ARG + '=' + tabKey,
    scopeSessionId,
  });
  const syncTag = buildCacheSyncSubtitleTag(options.runtime, syncState);
  const syncSection = buildModelSyncStatusSection({
    runtime: options.runtime,
    totalCount: models.length,
    syncState,
    syncNotice: options.syncNotice,
    syncResult: options.syncResult,
    changesCommandHint: `\`${commandPrefix} ${MODEL_CHANGES_ARG}\``,
  });
  const actionRow: OutboundCardActionButton[] = [{
    text: '同步上游模型',
    callbackData: callback(commandPrefix + ' ' + MODEL_TAB_ARG + '=' + activeGroup.key + ' ' + MODEL_REFRESH_ARG),
  }];
  if (syncState && syncState.history.length > 0) {
    actionRow.push({
      text: '同步变更记录',
      callbackData: callback(commandPrefix + ' ' + MODEL_CHANGES_ARG),
    });
  }

  const card: OutboundRichCard = {
    title: spec.runtimeLabel + ' 模型选择',
    subtitle: [
      spec.runtimeLabel + ' 模型目录 ' + String(models.length) + ' 项',
      '当前分类：' + activeGroup.label + ' (' + String(activeGroup.models.length) + ')',
      syncTag,
    ].filter(Boolean).join(' · '),
    template: 'blue',
    ...(tabs.length > 0 ? { tabLabel: '模型分类', tabs } : {}),
    selects: [{
      id: options.runtime + '_model_command_model',
      placeholder: '选择 ' + activeGroup.label + ' 模型（共 ' + String(activeGroup.models.length) + ' 项）',
      selectedCallbackData,
      options: [
        {
          text: '跟随默认（清除覆盖） · default',
          callbackData: defaultCallbackData,
        },
        ...tabModels.map((model) => ({
          text: formatModelOptionText(model),
          callbackData: callback(modelSelectionCommand(model.slug, options.runtime, crossRuntime)),
        })),
      ],
    }],
    sections: [
      {
        fields: [
          ['当前会话覆盖', override || '未设置覆盖（跟随默认）'],
          ['当前生效模型', options.effectiveModel || spec.readFallbackDefaultModel() || spec.defaultLabel],
        ],
      },
      ...(syncSection ? [syncSection] : []),
    ],
    actions: [actionRow],
    footer: [
      '点上方分类 Tab 切换模型分组，下拉选中后立即保存；也可直接发送 `/model <slug>` 指定任意模型。',
      ...(options.extraFooter || []),
    ],
    updateKey: options.runtime + '-model-picker:' + options.address.channelType + ':' + options.address.chatId,
    updateTtlMs: null,
  };

  return { card, activeTabKey: activeGroup.key, groups };
}

/** 构建模型同步变更历史卡片，展示最近多次实质新增/移除的完整模型列表。 */
export function buildRuntimeModelSyncChangesCard(options: {
  runtime: TabbedModelPickerRuntime;
  session: BridgeSession;
  address: ChannelAddress;
  scopeSessionId?: string;
  crossRuntime?: boolean;
  syncState?: RuntimeModelSyncState | null;
  models?: readonly PickerModelEntry[];
}): { response: string; card: OutboundRichCard } {
  const spec = RUNTIME_MODEL_PICKER_SPECS[options.runtime];
  const models = options.models ?? spec.listModels();
  const syncState = options.syncState !== undefined ? options.syncState : readTabbedRuntimeSyncState(options.runtime);
  const scopeSessionId = options.scopeSessionId || options.session.id;
  const crossRuntime = Boolean(options.crossRuntime);
  const commandPrefix = crossRuntime ? '/model --runtime ' + options.runtime : '/model';
  const callback = (command: string) => buildCommandCallbackData(command, scopeSessionId);
  const cadence = formatAutoSyncCadence();
  const syncTag = buildCacheSyncSubtitleTag(options.runtime, syncState);

  const sections: OutboundRichCardSection[] = [];
  const responseLines: string[] = [`${spec.runtimeLabel} 模型同步变更记录（当前共 ${models.length} 项）`];

  if (!syncState || syncState.history.length === 0) {
    const emptyLines: string[] = ['暂无模型新增或移除记录。'];
    if (syncState?.lastSuccessAt) {
      const ts = formatModelSyncTimestamp(syncState.lastSuccessAt);
      const triggerText = syncState.lastTrigger === 'scheduled' ? '定时自动' : '手动';
      emptyLines.push(`最近一次同步：${ts}（${triggerText} · 上游无变更）。`);
    } else if (syncState?.lastError) {
      emptyLines.push(`最近一次同步失败：${syncState.lastError}`);
    } else {
      emptyLines.push('点击下方「立即同步上游」即可拉取最新模型并开始记录变更历史。');
    }
    sections.push({ markdown: emptyLines.join('\n') });
    responseLines.push(...emptyLines);
  } else {
    for (const record of syncState.history) {
      const ts = formatModelSyncTimestamp(record.syncedAt) || record.syncedAt;
      const triggerText = record.trigger === 'scheduled' ? '定时自动' : '手动';
      const header = `**${ts}** · ${triggerText} · 同步后共 ${record.totalCount} 项`;
      const blockLines = [header];
      if (record.addedSlugs.length > 0) {
        blockLines.push(`新增 (${record.addedSlugs.length})：${formatSlugListInline(record.addedSlugs, 60)}`);
      }
      if (record.removedSlugs.length > 0) {
        blockLines.push(`移除 (${record.removedSlugs.length})：${formatSlugListInline(record.removedSlugs, 30)}`);
      }
      sections.push({ markdown: blockLines.join('\n') });
      responseLines.push(`${ts}（${triggerText}，共 ${record.totalCount} 项）：${[
        record.addedSlugs.length > 0 ? `新增 ${record.addedSlugs.length} 项（${record.addedSlugs.join('、')}）` : '',
        record.removedSlugs.length > 0 ? `移除 ${record.removedSlugs.length} 项（${record.removedSlugs.join('、')}）` : '',
      ].filter(Boolean).join('，')}`);
    }
  }

  const card: OutboundRichCard = {
    title: spec.runtimeLabel + ' 模型同步变更记录',
    subtitle: [
      '当前可用 ' + String(models.length) + ' 项',
      syncTag,
      cadence,
    ].filter(Boolean).join(' · '),
    template: 'blue',
    sections,
    actions: [[
      {
        text: '立即同步上游',
        type: 'primary',
        callbackData: callback(commandPrefix + ' ' + MODEL_REFRESH_ARG),
      },
      {
        text: '返回模型选择',
        callbackData: callback(commandPrefix),
      },
    ]],
    footer: ['仅展示发生模型新增或移除的同步记录（最多保留最近 8 次）。'],
    updateKey: options.runtime + '-model-picker:' + options.address.channelType + ':' + options.address.chatId,
    updateTtlMs: null,
  };

  return { response: responseLines.join('\n'), card };
}
