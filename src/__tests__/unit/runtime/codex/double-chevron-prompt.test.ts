import assert from 'node:assert/strict';
import { it } from 'node:test';
import { hasCodexResumeTmuxReadyPrompt } from '../../../../runtime/tmux/runtime.js';
import { hasCodexTuiInputPrompt, parseCodexTuiSelectionPrompt, waitForStableCodexTmuxInputPrompt } from '../../../../runtime/codex/tmux-provider.js';
import { extractCodexTuiErrorMessages } from '../../../../runtime/codex/tui-runtime-signals.js';

// The production failure had no title left in the captured resume history.
const resumedScreen = '\n  Worked for 11m 24s • Nov 16 at 11:38 PM\n\n\n» Ask Codex to do anything\n\n  GPT-6-Astra ultra · /opt/tiger/cuda-llm-utils\n  ? for shortcuts                                     ⚠ 2 warnings · f2 to view';

for (const marker of ['›', '»']) {
  it(`recognizes resumed and working Codex input with ${marker}`, async () => {
    const screen = resumedScreen.replace('»', marker);
    assert.equal(hasCodexResumeTmuxReadyPrompt(screen), true);
    assert.equal(hasCodexTuiInputPrompt(`• Working (2s • esc to interrupt)\n${marker} Follow up`), true);
    const result = await waitForStableCodexTmuxInputPrompt({
      targetPane: '%test',
      core: { capturePane: async () => ({ screen, command: 'fixture capture' }) },
    });
    assert.equal(result.screen, screen);
  });

  it(`does not mistake loading, credentials or numbered choices for ${marker} input`, () => {
    assert.equal(hasCodexTuiInputPrompt(`OpenAI Codex\nmodel: loading\n${marker} Ask Codex to do anything`), false);
    assert.equal(hasCodexTuiInputPrompt(`Resuming session…\n${marker} Ask Codex to do anything`), false);
    assert.equal(hasCodexTuiInputPrompt(`${marker} user input Username for 'https://github.com':\n  GPT-6-Astra ultra`), false);
    assert.equal(hasCodexTuiInputPrompt(`${marker} 1. Select something`), false);
    const permission = `› Ask Codex to do anything\nCodex wants to edit files.\n${marker} 1. Yes, proceed (y)\n  2. No (esc)\nPress enter to confirm or esc to cancel`;
    assert.equal(hasCodexTuiInputPrompt(permission), false);
    assert.equal(parseCodexTuiSelectionPrompt(permission)?.kind, 'permission');
    const generic = `${marker} 1. First option\n  2. Second option\nPress enter to confirm or esc to cancel`;
    assert.equal(parseCodexTuiSelectionPrompt(generic)?.kind, 'generic');
  });

  it(`keeps ${marker} input out of error messages and recognizes goal overlays`, () => {
    assert.deepEqual(extractCodexTuiErrorMessages(`■ Request failed\n${marker} Try again`), ['Request failed']);
    const overlay = `  Replace goal?\n  1. Replace current goal\n  ${marker} 2. Cancel\n  enter select · esc back\n» Ask Codex to do anything`;
    assert.equal(hasCodexTuiInputPrompt(overlay), false);
    assert.equal(parseCodexTuiSelectionPrompt(overlay)?.selectedIndex, 1);
  });
}

it('does not accept a shell or login prompt as Codex input', () => {
  assert.equal(hasCodexTuiInputPrompt('> echo hello\n? for shortcuts'), false);
  assert.equal(hasCodexTuiInputPrompt('Welcome to Codex\n1. Sign in with ChatGPT\n2. Sign in with Device Code\n3. Provide your own API key\nPress enter to continue'), false);
});
