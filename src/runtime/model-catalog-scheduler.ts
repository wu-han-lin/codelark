/**
 * 模型目录缓存预热与后台定期上游同步调度器。
 * Bridge 启动时异步预热本地模型缓存到内存，随后按固定周期后台刷新 Codex / Claude 上游模型列表。
 */
import {
  activeCodexModelsCachePath,
  resolveCodexUpstreamConnection,
  syncCodexModels,
  warmCodexModelsCache,
} from './codex/models.js';
import {
  resolveClaudeModelsCachePath,
  resolveClaudeUpstreamConnection,
  syncClaudeModels,
  warmClaudeModelsCache,
} from './claude/models.js';
import {
  getAutoModelSyncIntervalMs,
  readRuntimeModelSyncState,
  type ModelCatalogSyncResult,
  type ModelCatalogSyncRuntime,
} from './model-sync.js';

export interface ModelCatalogRefreshScheduler {
  start: () => void;
  stop: () => void;
  runOnce: (options?: { skipRecent?: boolean }) => Promise<void>;
}

const DEFAULT_INITIAL_SYNC_DELAY_MS = 20_000;

export function canAutoSyncRuntimeModels(
  runtime: ModelCatalogSyncRuntime,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (runtime === 'codex') {
    return Boolean(env.CODELARK_CODEX_MODELS_SYNC_COMMAND?.trim() || resolveCodexUpstreamConnection({ env }));
  }
  return Boolean(env.CODELARK_CLAUDE_MODELS_SYNC_COMMAND?.trim() || resolveClaudeUpstreamConnection({ env }));
}

export function createModelCatalogRefreshScheduler(options: {
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
  initialDelayMs?: number;
  now?: () => number;
  warmRuntime?: (runtime: ModelCatalogSyncRuntime) => Promise<unknown>;
  canSyncRuntime?: (runtime: ModelCatalogSyncRuntime) => boolean;
  syncRuntime?: (runtime: ModelCatalogSyncRuntime) => Promise<ModelCatalogSyncResult<{ slug: string }>>;
  readSyncState?: (runtime: ModelCatalogSyncRuntime) => ReturnType<typeof readRuntimeModelSyncState>;
  logInfo?: (message: string) => void;
  logWarn?: (message: string) => void;
} = {}): ModelCatalogRefreshScheduler {
  const env = options.env || process.env;
  const intervalMs = options.intervalMs ?? getAutoModelSyncIntervalMs(env);
  const initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_SYNC_DELAY_MS;
  const now = options.now || (() => Date.now());
  const warmRuntime = options.warmRuntime || ((runtime: ModelCatalogSyncRuntime) => (
    runtime === 'codex' ? warmCodexModelsCache() : warmClaudeModelsCache()
  ));
  const canSyncRuntime = options.canSyncRuntime || ((runtime: ModelCatalogSyncRuntime) => (
    canAutoSyncRuntimeModels(runtime, env)
  ));
  const syncRuntime = options.syncRuntime || ((runtime: ModelCatalogSyncRuntime) => (
    runtime === 'codex'
      ? syncCodexModels({ env, trigger: 'scheduled' })
      : syncClaudeModels({ env, trigger: 'scheduled' })
  ));
  const readSyncState = options.readSyncState || ((runtime: ModelCatalogSyncRuntime) => (
    readRuntimeModelSyncState(runtime, {
      cachePath: runtime === 'codex' ? activeCodexModelsCachePath() : resolveClaudeModelsCachePath(),
      env,
    })
  ));
  const logInfo = options.logInfo || ((message: string) => console.log(message));
  const logWarn = options.logWarn || ((message: string) => console.warn(message));

  let initialTimer: NodeJS.Timeout | null = null;
  let periodicTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  let runningTick = false;

  const runOnce = async (tickOptions?: { skipRecent?: boolean }): Promise<void> => {
    if (stopped || runningTick) return;
    runningTick = true;
    try {
      const runtimes: readonly ModelCatalogSyncRuntime[] = ['codex', 'claude'];
      for (const runtime of runtimes) {
        if (stopped) return;
        if (!canSyncRuntime(runtime)) continue;
        if (tickOptions?.skipRecent && intervalMs > 0) {
          const state = readSyncState(runtime);
          const lastMs = state?.lastSuccessAt ? Date.parse(state.lastSuccessAt) : Number.NaN;
          if (Number.isFinite(lastMs) && now() - lastMs < intervalMs * 0.8) {
            continue;
          }
        }
        try {
          const result = await syncRuntime(runtime);
          if (!result.ok) {
            logWarn(`[model-catalog] Scheduled ${runtime} sync failed: ${result.error || result.summary}`);
          } else if (result.addedSlugs.length > 0 || result.removedSlugs.length > 0) {
            logInfo(`[model-catalog] Scheduled ${runtime} sync updated catalog: ${result.summary}`);
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          logWarn(`[model-catalog] Scheduled ${runtime} sync threw: ${detail}`);
        }
      }
    } finally {
      runningTick = false;
    }
  };

  return {
    start() {
      stopped = false;
      void warmRuntime('codex').catch(() => {});
      void warmRuntime('claude').catch(() => {});
      if (intervalMs <= 0) return;

      initialTimer = setTimeout(() => {
        initialTimer = null;
        void runOnce({ skipRecent: true });
      }, Math.max(0, initialDelayMs));
      initialTimer.unref?.();

      periodicTimer = setInterval(() => {
        void runOnce({ skipRecent: false });
      }, intervalMs);
      periodicTimer.unref?.();
    },
    stop() {
      stopped = true;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
      }
    },
    runOnce,
  };
}
