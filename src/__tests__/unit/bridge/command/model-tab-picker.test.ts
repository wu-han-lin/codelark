import '../../../setup/test-setup.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attachModelTabPickerToFormCard,
  buildRuntimeModelSyncChangesCard,
  buildRuntimeModelTabPickerCard,
  extractModelTabArg,
  groupModelsByTab,
  MODEL_PICKER_CUSTOM_VALUE,
  parseModelTabPickerArgs,
  type PickerModelEntry,
} from '../../../../bridge/command/model-tab-picker.js';
import {
  clearClaudeModelCacheForTests,
  listCachedClaudeModels,
  listSelectableClaudeModels,
  readConfiguredClaudeModel,
  syncClaudeModels,
} from '../../../../runtime/claude/models.js';
import {
  clearCodexModelCacheForTests,
  listSelectableCodexModels,
  resolveCodexUpstreamConnection,
  syncCodexModels,
} from '../../../../runtime/codex/models.js';
import {
  clearModelSyncStateCacheForTests,
  readRuntimeModelSyncState,
} from '../../../../runtime/model-sync.js';
import { createModelCatalogRefreshScheduler } from '../../../../runtime/model-catalog-scheduler.js';
import { buildRichCardContent } from '../../../../channels/feishu/markdown.js';
import { parseCommandCallbackData } from '../../../../bridge/command/callbacks.js';
import { handleBridgeCommand } from '../../../../bridge/command/dispatch.js';
import { createConfigService } from '../../../../configuration/service.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter, inboundMessage } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnlyWaitForDeliveryQueuesForTests } from '../../../../channels/delivery/deliver.js';
import type { OutboundRichCard } from '../../../../domain/index.js';

describe('model-tab-picker', () => {
  const savedEnv = {
    CODEX_HOME: process.env.CODEX_HOME,
    CODELARK_CODEX_MODELS_CACHE_PATH: process.env.CODELARK_CODEX_MODELS_CACHE_PATH,
    CODELARK_CODEX_MODELS_SYNC_COMMAND: process.env.CODELARK_CODEX_MODELS_SYNC_COMMAND,
    CODELARK_CLAUDE_HOME: process.env.CODELARK_CLAUDE_HOME,
    CODELARK_CLAUDE_MODELS_CACHE_PATH: process.env.CODELARK_CLAUDE_MODELS_CACHE_PATH,
    CODELARK_CLAUDE_MODELS_SYNC_COMMAND: process.env.CODELARK_CLAUDE_MODELS_SYNC_COMMAND,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };

  beforeEach(() => {
    resetBridgeTestState();
    clearCodexModelCacheForTests();
    clearClaudeModelCacheForTests();
    clearModelSyncStateCacheForTests();
  });

  afterEach(() => {
    resetBridgeTestState();
    clearCodexModelCacheForTests();
    clearClaudeModelCacheForTests();
    clearModelSyncStateCacheForTests();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('extracts --model-tab, legacy --codex-model-tab, and --refresh/--sync flags cleanly', () => {
    assert.deepEqual(extractModelTabArg('codex --model-tab=gemini'), { args: 'codex', tab: 'gemini', refresh: false, invalid: false });
    assert.deepEqual(extractModelTabArg('claude --model-tab claude --refresh'), { args: 'claude', tab: 'claude', refresh: true, invalid: false });
    assert.deepEqual(extractModelTabArg('codex --codex-model-tab=grok --sync'), { args: 'codex', tab: 'grok', refresh: true, invalid: false });
    assert.equal(extractModelTabArg('codex --model-tab=bad!key').invalid, true);
    assert.equal(extractModelTabArg('codex --model-tab=gpt --model-tab=gemini').invalid, true);
    assert.deepEqual(parseModelTabPickerArgs('--model-tab=gpt'), { requested: true, tab: 'gpt', refresh: false, invalid: false });
    assert.deepEqual(parseModelTabPickerArgs('--refresh'), { requested: true, refresh: true, invalid: false });
    assert.deepEqual(parseModelTabPickerArgs('--model-tab=gpt --sync'), { requested: true, tab: 'gpt', refresh: true, invalid: false });
    assert.deepEqual(parseModelTabPickerArgs('gpt-6.2-astra'), { requested: false, refresh: false, invalid: false });
    assert.equal(parseModelTabPickerArgs('gpt-6.2-astra --model-tab=gpt').invalid, true);
    assert.equal(parseModelTabPickerArgs('gpt-6.2-astra --refresh').invalid, true);
    assert.deepEqual(extractModelTabArg('codex --changes'), { args: 'codex', refresh: false, changes: true, invalid: false });
    assert.deepEqual(parseModelTabPickerArgs('--changelog'), { requested: true, refresh: false, changes: true, invalid: false });
    assert.equal(parseModelTabPickerArgs('gpt-6.2-astra --changes').invalid, true);
  });

  it('groups models by featured, explicit group, and model family, splitting oversized groups', () => {
    const catalog: PickerModelEntry[] = [
      { slug: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      { slug: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra' },
      { slug: 'claude-opus-5-5', displayName: 'claude-opus-5-5' },
      { slug: 'sonnet', displayName: 'sonnet' },
      { slug: 'grok-4.7', displayName: 'grok-4.7' },
      { slug: 'cursor/kimi-k3', displayName: 'cursor/kimi-k3' },
      { slug: 'internal-model', displayName: 'internal-model', group: '团队私有' },
      ...Array.from({ length: 40 }, (_, index) => ({ slug: `gpt-5.${index}`, displayName: `gpt-5.${index}` })),
    ];
    const groups = groupModelsByTab(catalog);
    assert.deepEqual(groups.map((g) => g.label), ['常用', '团队私有', 'Claude', 'GPT 1', 'GPT 2', 'Gemini', 'Grok', '其他']);
    assert.equal(groups.find((g) => g.key === 'featured')?.models.length, 2);
    assert.equal(groups.find((g) => g.key === 'claude')?.models.length, 2);
    assert.equal(groups.find((g) => g.key === 'gpt_1')?.models.length, 36);
    assert.equal(groups.find((g) => g.key === 'gpt_2')?.models.length, 5);

    const withRecent = groupModelsByTab(catalog, {
      recentAddedSlugs: ['cursor/kimi-k3', 'grok-4.7', 'non-existent-model'],
    });
    assert.equal(withRecent[0]?.key, 'featured');
    assert.equal(withRecent[1]?.key, 'recent');
    assert.equal(withRecent[1]?.label, '最近新增');
    assert.deepEqual(withRecent[1]?.models.map((m) => m.slug), ['cursor/kimi-k3', 'grok-4.7']);
  });

  it('reads Claude models from explicit cache and settings.json while degrading cleanly when absent', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-claude-models-'));
    try {
      const missingCache = path.join(tmpDir, 'missing.json');
      const missingSettings = path.join(tmpDir, 'missing-settings.json');
      assert.deepEqual(listSelectableClaudeModels({ cachePath: missingCache, settingsPath: missingSettings }), []);

      const settingsPath = path.join(tmpDir, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({
        model: 'claude-opus-5-5',
        availableModels: ['claude-sonnet-5-5', 'gpt-6-astra'],
        modelSettings: { 'claude-fable-5-1': { effortLevel: 'high' } },
      }), 'utf-8');
      assert.equal(readConfiguredClaudeModel(settingsPath), 'claude-opus-5-5');
      const fromSettings = listSelectableClaudeModels({ cachePath: missingCache, settingsPath });
      assert.ok(fromSettings.some((m) => m.slug === 'claude-opus-5-5'));
      assert.ok(fromSettings.some((m) => m.slug === 'gpt-6-astra'));
      assert.ok(fromSettings.some((m) => m.slug === 'opus'));

      const cachePath = path.join(tmpDir, 'models_cache.json');
      fs.writeFileSync(cachePath, JSON.stringify({
        models: [
          { slug: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', group: 'Anthropic', featured: true },
          { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide' },
          { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra' },
        ],
      }), 'utf-8');
      const fromCache = listSelectableClaudeModels({ cachePath, settingsPath });
      assert.equal(fromCache.some((m) => m.slug === 'hidden-model'), false);
      assert.equal(fromCache[0]?.slug, 'claude-opus-5-5');
      assert.equal(fromCache[0]?.group, 'Anthropic');
      assert.ok(fromCache.some((m) => m.slug === 'gpt-6.2-astra'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders tab rows and up to 50 form select options in Feishu card JSON', () => {
    const catalog: PickerModelEntry[] = [
      { slug: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      ...Array.from({ length: 18 }, (_, index) => ({ slug: `gpt-6.${index}`, displayName: `gpt-6.${index}` })),
      { slug: 'grok-4.7', displayName: 'grok-4.7' },
    ];
    const baseCard: OutboundRichCard = {
      title: 'Test',
      sections: [],
      form: {
        optionElementId: 'clk_current_option',
        selects: [],
        extraInputs: [{ elementId: 'defaultModel', formName: 'cdx_model', label: '模型 (runtime.codex.model)', placeholder: '留空跟随默认' }],
        submitText: '保存',
        submitCallbackData: 'clk:cmd:/current-config codex',
        options: [],
      },
    };
    const attached = attachModelTabPickerToFormCard({
      runtime: 'codex',
      card: baseCard,
      target: 'session',
      overridden: false,
      requestedTab: 'gpt',
      tabCommand: (tabKey) => `/current-runtime codex --model-tab=${tabKey}`,
      models: catalog,
    });
    assert.equal(attached.activeTabKey, 'gpt');
    assert.equal(attached.card.tabs?.length, 4);
    const rendered = JSON.parse(buildRichCardContent(attached.card, 'oc_chat')) as any;
    const tabColumnSet = rendered.body.elements.find((el: any) => el.tag === 'column_set' && el.flex_mode === 'flow');
    assert.ok(tabColumnSet);
    assert.equal(tabColumnSet.columns.length, 4);
    const form = rendered.body.elements.find((el: any) => el.tag === 'form');
    const modelSelect = form.elements.find((el: any) => el.tag === 'select_static' && el.name === 'cdx_model');
    assert.equal(modelSelect.options.length, 20); // inherit + 18 gpt models + custom
    assert.equal(form.elements.some((el: any) => el.tag === 'input' && el.name === 'cdx_model_custom'), true);
  });

  it('supports Codex and Claude tab switching, dropdown selection, custom slug save, and /model picker end-to-end', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-model-tab-e2e-'));
    try {
      const codexCache = path.join(tmpDir, 'codex-models.json');
      fs.writeFileSync(codexCache, JSON.stringify({
        models: [
          { slug: 'gemini-4-neon', display_name: 'Gemini 4 Neon', visibility: 'list', supported_in_api: true },
          { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', supported_in_api: true },
          { slug: 'grok-4.7', display_name: 'grok-4.7', visibility: 'list', supported_in_api: true },
        ],
      }), 'utf-8');
      const claudeCache = path.join(tmpDir, 'claude-models.json');
      fs.writeFileSync(claudeCache, JSON.stringify({
        models: [
          { slug: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', featured: true },
          { slug: 'claude-sonnet-5-5', display_name: 'claude-sonnet-5-5' },
          { slug: 'gpt-6.2-astra', display_name: 'gpt-6.2-astra' },
        ],
      }), 'utf-8');
      process.env.CODELARK_CODEX_MODELS_CACHE_PATH = codexCache;
      process.env.CODELARK_CLAUDE_MODELS_CACHE_PATH = claudeCache;

      const store = initBridgeTestContext();
      const session = store.createSession('Tab Picker', '', '', os.tmpdir());
      const address = { channelType: 'feishu' as const, chatId: `tab-picker-${session.id}` };
      store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
      const adapter = new RecordingAdapter();
      const deps = {
        getActiveTask: () => undefined,
        diagnoseSessionHealth: async () => null,
        diagnoseAllActiveSessions: async () => [],
      };
      const send = async (text: string, raw?: Record<string, unknown>, callbackData?: string) => {
        await handleBridgeCommand(adapter, { ...inboundMessage(address, text, `msg-${adapter.sent.length}`), raw, callbackData }, text, deps);
        await _testOnlyWaitForDeliveryQueuesForTests(adapter);
        return adapter.sent.at(-1)!;
      };

      // Codex /current tab switch + save dropdown + save custom slug
      const initial = await send('/current');
      assert.ok((initial.richCard?.tabs?.length || 0) >= 3);
      const grokTab = initial.richCard!.tabs!.find((tab) => tab.text.startsWith('Grok'));
      assert.ok(grokTab?.callbackData);
      const grokCmd = parseCommandCallbackData(grokTab!.callbackData!)!.commandText;
      assert.equal(grokCmd, '/current-runtime codex --model-tab=grok');

      const switched = await send(grokCmd, { event: { context: { open_message_id: 'reply-1' } } }, grokTab!.callbackData);
      assert.equal(switched.richCardUpdateMessageId, 'reply-1');
      const switchedSelect = switched.richCard!.form!.selects!.find((s) => s.elementId === 'defaultModel')!;
      assert.ok(switchedSelect.options.some((opt) => opt.callbackData === 'grok-4.7'));

      await send('/current-config codex', { event: { action: { form_value: { cdx_model: 'grok-4.7' } } } });
      const config = createConfigService({ migrate: false, env: {} });
      const codexScope = { kind: 'session' as const, sessionId: session.id };
      assert.equal(config.get('runtime.codex.model', codexScope), 'grok-4.7');

      const emptyCustom = await send('/current-config codex', {
        event: { action: { form_value: { cdx_model: MODEL_PICKER_CUSTOM_VALUE, cdx_model_custom: '' } } },
      });
      assert.match(emptyCustom.text, /请在自定义模型（slug）中填写模型名称/);

      const savedCustom = await send('/current-config codex', {
        event: { action: { form_value: { cdx_model: MODEL_PICKER_CUSTOM_VALUE, cdx_model_custom: 'custom/codex-preview' } } },
      });
      assert.equal(config.get('runtime.codex.model', codexScope), 'custom/codex-preview');
      assert.equal(savedCustom.richCard!.form!.selects!.find((s) => s.elementId === 'defaultModel')?.selectedCallbackData, MODEL_PICKER_CUSTOM_VALUE);
      assert.equal(savedCustom.richCard!.form!.extraInputs!.find((i) => i.elementId === 'cdx_model_custom')?.defaultValue, 'custom/codex-preview');

      // Codex /model interactive picker with tabs
      const codexModelCard = await send('/model');
      assert.equal(codexModelCard.richCard?.title, 'Codex 模型选择');
      assert.ok((codexModelCard.richCard?.tabs?.length || 0) >= 3);

      // Claude /current tab switch + custom slug save + /set global custom slug
      const claudeCard = await send('/current-runtime claude');
      assert.ok((claudeCard.richCard?.tabs?.length || 0) >= 2);
      const claudeGptTab = claudeCard.richCard!.tabs!.find((tab) => tab.text.startsWith('GPT'));
      assert.ok(claudeGptTab?.callbackData);
      assert.equal(parseCommandCallbackData(claudeGptTab!.callbackData!)!.commandText, '/current-runtime claude --model-tab=gpt');

      await send('/current-config claude', {
        event: { action: { form_value: { cld_model: MODEL_PICKER_CUSTOM_VALUE, cld_model_custom: 'claude-custom-test' } } },
      });
      const activeClaudeSessionId = store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId;
      assert.equal(config.get('runtime.claude.model', { kind: 'session', sessionId: activeClaudeSessionId }), 'claude-custom-test');

      // Claude /model interactive picker card
      const claudeModelCard = await send('/model');
      assert.equal(claudeModelCard.richCard?.title, 'Claude Code 模型选择');
      assert.ok((claudeModelCard.richCard?.tabs?.length || 0) >= 2);

      // /set --group runtime.claude custom slug save
      const setClaudeCard = await send('/set --group runtime.claude');
      assert.ok((setClaudeCard.richCard?.tabs?.length || 0) >= 2);
      await send('/set --group runtime.claude', {
        event: { action: { form_value: { cld_model: MODEL_PICKER_CUSTOM_VALUE, cld_model_custom: 'claude-global-custom' } } },
      });
      assert.equal(config.get('runtime.claude.model'), 'claude-global-custom');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds /model picker card with tabs before select in Feishu JSON', () => {
    const store = initBridgeTestContext();
    const session = store.createSession('Picker Card', '', '', os.tmpdir());
    const built = buildRuntimeModelTabPickerCard({
      runtime: 'claude',
      session,
      address: { channelType: 'feishu', chatId: 'oc_picker' },
      models: [
        { slug: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        { slug: 'gpt-6.2-astra', displayName: 'gpt-6.2-astra' },
      ],
    });
    assert.ok(built);
    const json = JSON.parse(buildRichCardContent(built!.card, 'oc_picker')) as any;
    const tabIndex = json.body.elements.findIndex((el: any) => el.tag === 'column_set' && el.flex_mode === 'flow');
    const selectIndex = json.body.elements.findIndex((el: any) => el.tag === 'select_static');
    assert.ok(tabIndex >= 0 && selectIndex > tabIndex);
    assert.equal(built!.card.actions?.[0]?.[0]?.text, '同步上游模型');
  });

  it('syncs Codex models via upstream /v1/models and custom sync command while preserving existing metadata', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-codex-sync-'));
    try {
      const configPath = path.join(tmpDir, 'config.toml');
      const authPath = path.join(tmpDir, 'auth.json');
      const cachePath = path.join(tmpDir, 'models_cache.json');
      fs.writeFileSync(configPath, [
        'model_provider = "OpenAI"',
        '[model_providers.OpenAI]',
        'base_url = "http://gateway.local:8080"',
      ].join('\n'), 'utf-8');
      fs.writeFileSync(authPath, JSON.stringify({ OPENAI_API_KEY: 'sk-test-token' }), 'utf-8');
      fs.writeFileSync(cachePath, JSON.stringify({
        sync_fingerprint: 'stale',
        models: [
          { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', supported_in_api: true, base_instructions: 'keep-me' },
        ],
      }), 'utf-8');

      const conn = resolveCodexUpstreamConnection({ configPath, authPath, env: {} });
      assert.deepEqual(conn, { baseUrl: 'http://gateway.local:8080', apiKey: 'sk-test-token' });

      let seenUrl = '';
      let seenAuth = '';
      const synced = await syncCodexModels({
        cachePath,
        configPath,
        authPath,
        env: {},
        fetchImpl: async (input, init) => {
          seenUrl = String(input);
          seenAuth = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
          return new Response(JSON.stringify({
            data: [
              { id: 'gpt-6.2-astra', display_name: 'raw-should-not-overwrite' },
              { id: 'cursor/gpt-6.3-astra@1m', display_name: 'GPT 6.3 Astra 1M' },
              { id: 'grok-imagine-image', display_name: 'filtered-out' },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      assert.equal(seenUrl, 'http://gateway.local:8080/v1/models');
      assert.equal(seenAuth, 'Bearer sk-test-token');
      assert.equal(synced.ok, true);
      assert.equal(synced.source, 'upstream');
      assert.deepEqual(synced.addedSlugs, ['cursor/gpt-6.3-astra@1m']);
      assert.match(synced.summary, /新增 1 项.*cursor\/gpt-6\.3-astra@1m/);

      const written = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as any;
      assert.equal(written.sync_fingerprint, undefined);
      assert.equal(written.models.find((m: any) => m.slug === 'gpt-6.2-astra')?.display_name, 'GPT-6.2-Astra');
      assert.equal(written.models.find((m: any) => m.slug === 'cursor/gpt-6.3-astra@1m')?.base_instructions, 'keep-me');
      assert.equal(listSelectableCodexModels(cachePath).some((m) => m.slug === 'grok-imagine-image'), false);

      const cmdFailed = await syncCodexModels({
        cachePath,
        env: {},
        syncCommand: 'fake-sync',
        runCommand: async () => { throw new Error('gateway down'); },
      });
      assert.equal(cmdFailed.ok, false);
      assert.match(cmdFailed.summary, /同步失败.*gateway down/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads claude-picker format and syncs Claude models via upstream /v1/models', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-claude-sync-'));
    try {
      const pickerPath = path.join(tmpDir, 'picker.json');
      fs.writeFileSync(pickerPath, JSON.stringify({
        modelPicker: {
          options: [
            { model: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
          ],
        },
      }), 'utf-8');
      assert.deepEqual(listCachedClaudeModels(pickerPath), [
        { slug: 'claude-fable-5-1', displayName: 'Claude Fable 5.1' },
      ]);

      const cachePath = path.join(tmpDir, 'models_cache.json');
      const settingsPath = path.join(tmpDir, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://claude-gw.local',
          ANTHROPIC_AUTH_TOKEN: 'atk-123',
        },
      }), 'utf-8');
      const synced = await syncClaudeModels({
        cachePath,
        settingsPath,
        env: {},
        fetchImpl: async (input, init) => {
          assert.equal(String(input), 'https://claude-gw.local/v1/models');
          assert.equal((init?.headers as Record<string, string>)['x-api-key'], 'atk-123');
          return new Response(JSON.stringify({
            data: [
              { id: 'claude-fable-5-1', display_name: 'Claude Fable 5.1' },
              { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      });
      assert.equal(synced.ok, true);
      assert.deepEqual(synced.addedSlugs, ['claude-fable-5-1', 'claude-opus-5-5']);
      assert.equal(listSelectableClaudeModels({ cachePath, settingsPath }).length, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles sync button callbacks on /current-runtime, /set, and /model without saving /set form', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-sync-cmd-'));
    try {
      const codexCache = path.join(tmpDir, 'models_cache.json');
      fs.writeFileSync(codexCache, JSON.stringify({
        models: [
          { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', supported_in_api: true },
          { slug: 'grok-4.7', display_name: 'grok-4.7', visibility: 'list', supported_in_api: true },
        ],
      }), 'utf-8');
      process.env.CODELARK_CODEX_MODELS_CACHE_PATH = codexCache;
      process.env.CODELARK_CODEX_MODELS_SYNC_COMMAND = `node -e "const fs=require('fs');const p=process.env.CODELARK_CODEX_MODELS_CACHE_PATH;const d=JSON.parse(fs.readFileSync(p,'utf8'));if(!d.models.some(m=>m.slug==='cursor/gpt-6.3-astra@1m')){d.models.push({slug:'cursor/gpt-6.3-astra@1m',display_name:'GPT-6.3-Astra 1M',visibility:'list',supported_in_api:true});fs.writeFileSync(p,JSON.stringify(d));}"`;

      const store = initBridgeTestContext();
      const session = store.createSession('Sync Flow', '', '', os.tmpdir());
      const address = { channelType: 'feishu' as const, chatId: `sync-flow-${session.id}` };
      store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
      const adapter = new RecordingAdapter();
      const deps = {
        getActiveTask: () => undefined,
        diagnoseSessionHealth: async () => null,
        diagnoseAllActiveSessions: async () => [],
      };
      const send = async (text: string, raw?: Record<string, unknown>, callbackData?: string) => {
        await handleBridgeCommand(adapter, { ...inboundMessage(address, text, `msg-${adapter.sent.length}`), raw, callbackData }, text, deps);
        await _testOnlyWaitForDeliveryQueuesForTests(adapter);
        return adapter.sent.at(-1)!;
      };

      const initialCurrent = await send('/current');
      const syncAction = initialCurrent.richCard?.form?.controlBar?.actions?.find((btn) => btn.text === '同步上游模型');
      assert.ok(syncAction?.callbackData);
      const syncCmd = parseCommandCallbackData(syncAction!.callbackData!)!.commandText;
      assert.match(syncCmd, /^\/current-runtime codex .*--refresh$/);

      const refreshedCurrent = await send(syncCmd, { event: { context: { open_message_id: 'reply-cur' } } }, syncAction!.callbackData);
      assert.equal(refreshedCurrent.richCardUpdateMessageId, 'reply-cur');
      assert.match(refreshedCurrent.text, /新增 1 项.*cursor\/gpt-6\.3-astra@1m/);
      assert.ok(refreshedCurrent.richCard!.form!.selects!.find((s) => s.elementId === 'defaultModel')!.options.some((o) => o.callbackData === 'cursor/gpt-6.3-astra@1m'));

      // /set --group runtime.codex --refresh must not submit form values even if form_value is present
      const refreshedSet = await send('/set --group runtime.codex --refresh', {
        event: { context: { open_message_id: 'reply-set' }, action: { form_value: { cdx_model: 'grok-4.7' } } },
      });
      assert.match(refreshedSet.text, /已是最新/);
      assert.notEqual(createConfigService({ migrate: false, env: {} }).get('runtime.codex.model'), 'grok-4.7');

      const refreshedModel = await send('/model --refresh');
      assert.equal(refreshedModel.richCard?.title, 'Codex 模型选择');
      assert.match(refreshedModel.text, /已是最新/);
      assert.equal(refreshedModel.richCard?.actions?.[0]?.[0]?.text, '同步上游模型');
      assert.equal(refreshedModel.richCard?.actions?.[0]?.[1]?.text, '同步变更记录');

      // Even after switching tabs or a subsequent no-op sync, recent tab and added slugs remain visible.
      assert.ok(refreshedModel.richCard?.tabs?.some((tab) => tab.text.startsWith('最近新增 (1)')));
      const switchedBack = await send('/model --model-tab=grok');
      const switchedMarkdown = switchedBack.richCard?.sections.map((s) => s.markdown || '').join('\n') || '';
      assert.match(switchedMarkdown, /最近新增 \(1\).*cursor\/gpt-6\.3-astra@1m/);
      assert.ok(switchedBack.richCard?.tabs?.some((tab) => tab.text.startsWith('最近新增 (1)')));

      // /model --changes shows full change history on the same updateKey.
      const changesCard = await send('/model --changes');
      assert.equal(changesCard.richCard?.title, 'Codex 模型同步变更记录');
      assert.equal(changesCard.richCard?.updateKey, refreshedModel.richCard?.updateKey);
      assert.match(changesCard.text, /cursor\/gpt-6\.3-astra@1m/);
      assert.equal(changesCard.richCard?.actions?.[0]?.[0]?.text, '立即同步上游');
      assert.equal(changesCard.richCard?.actions?.[0]?.[1]?.text, '返回模型选择');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent sync requests and persists changelog across no-op syncs and scheduler runs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-sync-sched-'));
    try {
      const cachePath = path.join(tmpDir, 'models_cache.json');
      const stateFilePath = path.join(tmpDir, 'model-sync-state.json');
      fs.writeFileSync(cachePath, JSON.stringify({
        models: [
          { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', supported_in_api: true },
        ],
      }), 'utf-8');

      let runnerCalls = 0;
      const runCommand = async () => {
        runnerCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 40));
        fs.writeFileSync(cachePath, JSON.stringify({
          models: [
            { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', supported_in_api: true },
            { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_in_api: true },
            { slug: 'gemini-helium', display_name: 'Gemini Helium', visibility: 'list', supported_in_api: true },
          ],
        }), 'utf-8');
        return { stdout: '', stderr: '' };
      };

      // Concurrent calls share one in-flight sync.
      const [first, second] = await Promise.all([
        syncCodexModels({ cachePath, stateFilePath, env: {}, syncCommand: 'mock-sync', runCommand }),
        syncCodexModels({ cachePath, stateFilePath, env: {}, syncCommand: 'mock-sync', runCommand }),
      ]);
      assert.equal(runnerCalls, 1);
      assert.deepEqual(first.addedSlugs, ['gpt-6.3-astra', 'gemini-helium']);
      assert.deepEqual(second.addedSlugs, ['gpt-6.3-astra', 'gemini-helium']);

      // A subsequent no-op sync preserves lastChange and history.
      const noop = await syncCodexModels({
        cachePath,
        stateFilePath,
        env: {},
        trigger: 'scheduled',
        syncCommand: 'mock-sync',
        runCommand: async () => ({ stdout: '', stderr: '' }),
      });
      assert.equal(noop.ok, true);
      assert.deepEqual(noop.addedSlugs, []);

      const persisted = readRuntimeModelSyncState('codex', { cachePath, stateFilePath });
      assert.ok(persisted);
      assert.equal(persisted!.lastTrigger, 'scheduled');
      assert.deepEqual(persisted!.lastAddedSlugs, []);
      assert.deepEqual(persisted!.lastChange?.addedSlugs, ['gpt-6.3-astra', 'gemini-helium']);
      assert.equal(persisted!.history.length, 1);

      const store = initBridgeTestContext();
      const session = store.createSession('Changes View', '', '', os.tmpdir());
      const changesView = buildRuntimeModelSyncChangesCard({
        runtime: 'codex',
        session,
        address: { channelType: 'feishu', chatId: 'oc_changes' },
        syncState: persisted,
        models: listSelectableCodexModels(cachePath),
      });
      assert.match(changesView.response, /gpt-6\.3-astra/);
      assert.match(changesView.response, /gemini-helium/);

      // Scheduler warms both runtimes and skips recently synced runtime on startup check.
      const warmed: string[] = [];
      const synced: string[] = [];
      const nowMs = Date.parse(persisted!.lastSuccessAt!) + 60_000;
      const scheduler = createModelCatalogRefreshScheduler({
        intervalMs: 30 * 60 * 1000,
        initialDelayMs: 60_000,
        now: () => nowMs,
        warmRuntime: async (rt) => { warmed.push(rt); },
        canSyncRuntime: () => true,
        readSyncState: (rt) => (rt === 'codex' ? persisted : null),
        syncRuntime: async (rt) => {
          synced.push(rt);
          return {
            ok: true,
            source: 'upstream',
            models: [],
            totalCount: 1,
            addedSlugs: [],
            removedSlugs: [],
            summary: 'ok',
          };
        },
        logInfo: () => {},
        logWarn: () => {},
      });
      scheduler.start();
      await scheduler.runOnce({ skipRecent: true });
      assert.deepEqual(warmed, ['codex', 'claude']);
      assert.deepEqual(synced, ['claude']);

      await scheduler.runOnce({ skipRecent: false });
      assert.deepEqual(synced, ['claude', 'codex', 'claude']);
      scheduler.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
