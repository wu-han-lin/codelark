import '../../../setup/test-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clearCodexModelCacheForTests,
  findSelectableCodexModel,
  isCliOnlyCodexModel,
  listCachedCodexModels,
  listSelectableCodexModels,
  readConfiguredCodexModel,
  warmCodexModelsCache,
} from '../../../../runtime/codex/models.js';

describe('listCachedCodexModels', () => {
  it('returns empty for missing cache files and parses cached models', () => {
    const missing = path.join(os.tmpdir(), `codex-models-missing-${Date.now()}.json`);
    assert.deepEqual(listCachedCodexModels(missing), []);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-models-test-'));
    const cachePath = path.join(tmpDir, 'models_cache.json');
    try {
      fs.writeFileSync(cachePath, JSON.stringify({
        models: [
          { slug: 'gpt-5.4', display_name: 'gpt-5.4', visibility: 'list', supported_in_api: true },
          { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4-Mini', visibility: 'list', supported_in_api: true },
          { slug: 'gpt-5.4', display_name: 'duplicate', visibility: 'hide', supported_in_api: false },
          { slug: '', display_name: 'invalid', visibility: 'list', supported_in_api: true },
        ],
      }), 'utf-8');

      assert.deepEqual(listCachedCodexModels(cachePath), [
        {
          slug: 'gpt-5.4',
          displayName: 'gpt-5.4',
          visibility: 'list',
          supportedInApi: true,
        },
        {
          slug: 'gpt-5.4-mini',
          displayName: 'GPT-5.4-Mini',
          visibility: 'list',
          supportedInApi: true,
        },
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reads the top-level default model from Codex config', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-test-'));
    const configPath = path.join(tmpDir, 'config.toml');
    try {
      fs.writeFileSync(configPath, [
        'model = "gpt-5.4"',
        'model_reasoning_effort = "xhigh"',
        '',
        '[windows]',
        'sandbox = "elevated"',
        '',
        '[profiles.fast]',
        'model = "gpt-5.4-mini"',
      ].join('\n'), 'utf-8');

      assert.equal(readConfiguredCodexModel(configPath), 'gpt-5.4');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('filters hidden models but keeps CLI-only models selectable', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-models-test-'));
    const cachePath = path.join(tmpDir, 'models_cache.json');
    try {
      fs.writeFileSync(cachePath, JSON.stringify({
        models: [
          { slug: 'gpt-5.4', display_name: 'gpt-5.4', visibility: 'list', supported_in_api: true },
          { slug: 'gpt-5.3-codex-spark', display_name: 'gpt-5.3-codex-spark', visibility: 'list', supported_in_api: false },
          { slug: 'gpt-5-hidden', display_name: 'gpt-5-hidden', visibility: 'hide', supported_in_api: true },
        ],
      }), 'utf-8');

      assert.deepEqual(listSelectableCodexModels(cachePath), [
        {
          slug: 'gpt-5.4',
          displayName: 'gpt-5.4',
          visibility: 'list',
          supportedInApi: true,
        },
        {
          slug: 'gpt-5.3-codex-spark',
          displayName: 'gpt-5.3-codex-spark',
          visibility: 'list',
          supportedInApi: false,
        },
      ]);
      assert.deepEqual(findSelectableCodexModel('gpt-5-hidden', cachePath), null);
      assert.equal(isCliOnlyCodexModel(findSelectableCodexModel('gpt-5.3-codex-spark', cachePath)), true);
      assert.equal(isCliOnlyCodexModel(findSelectableCodexModel('gpt-5.4', cachePath)), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caches parsed models in memory by file stat and invalidates when the file changes', async () => {
    clearCodexModelCacheForTests();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-models-cache-'));
    const cachePath = path.join(tmpDir, 'models_cache.json');
    const origReadFileSync = fs.readFileSync;
    let readCount = 0;
    try {
      fs.writeFileSync(cachePath, JSON.stringify({
        models: [
          { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', supported_in_api: true },
        ],
      }), 'utf-8');

      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = ((target: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (typeof target === 'string' && path.resolve(target) === path.resolve(cachePath)) {
          readCount += 1;
        }
        return (origReadFileSync as (...args: unknown[]) => unknown).call(fs, target, ...rest);
      }) as typeof fs.readFileSync;

      assert.equal(listSelectableCodexModels(cachePath).length, 1);
      assert.equal(findSelectableCodexModel('gpt-6.2-astra', cachePath)?.slug, 'gpt-6.2-astra');
      assert.equal(listCachedCodexModels(cachePath).length, 1);
      assert.equal(readCount, 1);

      // Overwrite with additional model; stat change must invalidate cache automatically.
      fs.writeFileSync(cachePath, JSON.stringify({
        models: [
          { slug: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', visibility: 'list', supported_in_api: true },
          { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', supported_in_api: true },
        ],
      }), 'utf-8');

      assert.equal(listSelectableCodexModels(cachePath).length, 2);
      assert.equal(findSelectableCodexModel('gpt-6.3-astra', cachePath)?.slug, 'gpt-6.3-astra');
      assert.equal(readCount, 2);

      // Async warm on an already-warmed file should not re-read synchronously.
      clearCodexModelCacheForTests();
      const warmed = await warmCodexModelsCache(cachePath);
      assert.equal(warmed.length, 2);
      assert.equal(listSelectableCodexModels(cachePath).length, 2);
      assert.equal(readCount, 2);
    } finally {
      (fs as { readFileSync: typeof fs.readFileSync }).readFileSync = origReadFileSync;
      clearCodexModelCacheForTests();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
