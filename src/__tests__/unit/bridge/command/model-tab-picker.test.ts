import '../../../setup/test-setup.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  attachModelTabPickerToFormCard,
  buildRuntimeModelTabPickerCard,
  extractModelTabArg,
  groupModelsByTab,
  MODEL_PICKER_CUSTOM_VALUE,
  parseModelTabPickerArgs,
  type PickerModelEntry,
} from '../../../../bridge/command/model-tab-picker.js';
import { listSelectableClaudeModels, readConfiguredClaudeModel } from '../../../../runtime/claude/models.js';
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
    CODELARK_CLAUDE_HOME: process.env.CODELARK_CLAUDE_HOME,
    CODELARK_CLAUDE_MODELS_CACHE_PATH: process.env.CODELARK_CLAUDE_MODELS_CACHE_PATH,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };

  beforeEach(() => resetBridgeTestState());

  afterEach(() => {
    resetBridgeTestState();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('extracts both --model-tab and legacy --codex-model-tab flags cleanly', () => {
    assert.deepEqual(extractModelTabArg('codex --model-tab=gemini'), { args: 'codex', tab: 'gemini', invalid: false });
    assert.deepEqual(extractModelTabArg('claude --model-tab claude'), { args: 'claude', tab: 'claude', invalid: false });
    assert.deepEqual(extractModelTabArg('codex --codex-model-tab=grok'), { args: 'codex', tab: 'grok', invalid: false });
    assert.equal(extractModelTabArg('codex --model-tab=bad!key').invalid, true);
    assert.equal(extractModelTabArg('codex --model-tab=gpt --model-tab=gemini').invalid, true);
    assert.deepEqual(parseModelTabPickerArgs('--model-tab=gpt'), { requested: true, tab: 'gpt', invalid: false });
    assert.deepEqual(parseModelTabPickerArgs('gpt-6.2-astra'), { requested: false, invalid: false });
    assert.equal(parseModelTabPickerArgs('gpt-6.2-astra --model-tab=gpt').invalid, true);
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
  });
});
