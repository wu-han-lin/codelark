import '../../../setup/test-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { codexWindowArgs, codexWindowConfig } from '../../../../runtime/codex/context-window.js';
import { appServerThreadOptions } from '../../../../runtime/codex/app-server-provider.js';
import { buildCodexResumeTmuxCommand } from '../../../../runtime/tmux/runtime.js';
import { configToTomlShape, tomlToConfigPatch } from '../../../../configuration/schema.js';

describe('Codex context window helpers and wiring', () => {
  it('returns empty config and CLI args when contextWindow is unset', () => {
    assert.deepEqual(codexWindowConfig(undefined), {});
    assert.deepEqual(codexWindowArgs(undefined), []);
  });

  it('derives model_context_window and floored 90% auto-compact limit', () => {
    assert.deepEqual(codexWindowConfig(262_144), {
      model_context_window: 262_144,
      model_auto_compact_token_limit: 235_929,
    });
    assert.deepEqual(codexWindowConfig(524_288), {
      model_context_window: 524_288,
      model_auto_compact_token_limit: 471_859,
    });
    assert.deepEqual(codexWindowConfig(1_048_576), {
      model_context_window: 1_048_576,
      model_auto_compact_token_limit: 943_718,
    });
    assert.deepEqual(codexWindowConfig(387_654), {
      model_context_window: 387_654,
      model_auto_compact_token_limit: 348_888,
    });
    assert.deepEqual(codexWindowConfig(2), {
      model_context_window: 2,
      model_auto_compact_token_limit: 1,
    });
    assert.deepEqual(codexWindowArgs(524_288), [
      '--config',
      'model_context_window=524288',
      '--config',
      'model_auto_compact_token_limit=471859',
    ]);
  });

  it('includes context window overrides in appServerThreadOptions only when configured', () => {
    const withoutWindow = appServerThreadOptions({
      prompt: 'hi',
      sessionId: 'sess-1',
    });
    assert.equal('model_context_window' in withoutWindow.config, false);
    assert.equal('model_auto_compact_token_limit' in withoutWindow.config, false);

    const withWindow = appServerThreadOptions({
      prompt: 'hi',
      sessionId: 'sess-1',
      contextWindow: 524_288,
      modelReasoningEffort: 'high',
      networkAccessEnabled: true,
    });
    assert.deepEqual(withWindow.config, {
      model_context_window: 524_288,
      model_auto_compact_token_limit: 471_859,
      model_reasoning_effort: 'high',
      'sandbox_workspace_write.network_access': true,
    });
  });

  it('forwards contextWindow through buildCodexResumeTmuxCommand', () => {
    const { codexCommand } = buildCodexResumeTmuxCommand({
      sessionName: 'codex_test-window',
      threadId: '019e46bc-f466-71d3-a186-a2ce89051958',
      bridgeSessionId: 'bridge-window',
      contextWindow: 262_144,
    });
    assert.match(codexCommand, /--config model_context_window=262144/);
    assert.match(codexCommand, /--config model_auto_compact_token_limit=235929/);
  });

  it('round-trips runtime.codex.context_window in TOML config schema and rejects invalid values', () => {
    const patch = tomlToConfigPatch({
      runtime: { codex: { context_window: 524_288 } },
    });
    assert.equal(patch.runtime?.codex?.contextWindow, 524_288);
    assert.deepEqual(configToTomlShape(patch), {
      runtime: { codex: { context_window: 524_288 } },
    });

    assert.throws(() => tomlToConfigPatch({ runtime: { codex: { context_window: 1 } } }));
    assert.throws(() => tomlToConfigPatch({ runtime: { codex: { context_window: 1024.5 } } }));
  });
});
