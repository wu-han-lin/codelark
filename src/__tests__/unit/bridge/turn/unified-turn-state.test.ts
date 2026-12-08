import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  applyUnifiedTurnContextUsage,
  applyUnifiedTurnGoalStatus,
  applyUnifiedTurnHistoryModelText,
  applyUnifiedTurnHistoryModelTextSnapshot,
  applyUnifiedTurnHistoryTools,
  applyUnifiedTurnHistorySystemText,
  applyUnifiedTurnHistoryMarkdown,
  applyUnifiedTurnHistoryUserText,
  applyUnifiedTurnStatusNote,
  applyUnifiedTurnTasks,
  applyUnifiedTurnToolEvent,
  createUnifiedTurnProgressState,
  recordUnifiedTurnActivity,
  recordUnifiedTurnContentResponse,
} from '../../../../bridge/turn/unified-turn-state.js';
import { codexTurnEventFromSdkToolEvent } from '../../../../runtime/codex/turn-events.js';
import { formatAutomatedInput } from '../../../../shared/automated-input.js';
import { withInputReceipt, readInputReceipt, latestInputMessageId } from '../../../../shared/accepted-input.js';
import { buildHistoryPage } from '../../../../channels/feishu/streaming-history-page.js';

describe('unified-turn-state', () => {
  it('ends commentary at a new call but preserves streaming text when an earlier result arrives', () => {
    const state = createUnifiedTurnProgressState(1000);
    applyUnifiedTurnHistoryModelTextSnapshot(state, 'PLAN');
    applyUnifiedTurnHistoryTools(state, [{ id: 'first', name: 'Bash', status: 'running' }]);
    const plan = state.historyItems[0];
    assert.ok(plan.type === 'markdown');
    assert.equal(plan.streaming, false);
    applyUnifiedTurnHistoryModelTextSnapshot(state, 'PLANLATEST');
    const before = state.historyItems.length;
    applyUnifiedTurnHistoryTools(state, [{ id: 'first', name: 'Bash', status: 'complete', output: 'done' }]);
    assert.equal(state.historyItems.length, before, 'late completion must not append an empty panel');
    const latest = state.historyItems.at(-1);
    assert.ok(latest?.type === 'markdown');
    assert.equal(latest.content, 'LATEST');
    assert.equal(latest.streaming, true);
  });
  it('retains input IDs through replay, deduplicates IDs but not identical human prompts', () => {
    const state = createUnifiedTurnProgressState(1000);
    const msg = { messageId: 'om_first', text: 'same prompt', timestamp: 0,
      address: { channelType: 'feishu', chatId: 'chat', userId: 'user' } };
    const first = withInputReceipt(msg.text, msg);
    applyUnifiedTurnHistoryUserText(state, first);
    applyUnifiedTurnHistoryUserText(state, first);
    const second = withInputReceipt(msg.text, { ...msg, messageId: 'om_second' });
    applyUnifiedTurnHistoryUserText(state, `${second}\n<local_attachments>file</local_attachments>`);
    assert.equal(state.historyItems.length, 2);
    assert.equal(latestInputMessageId(state.historyItems), 'om_second');
    assert.doesNotMatch(JSON.stringify(state.historyItems), /codelark_input/);
    assert.equal(readInputReceipt(first).text, msg.text);
    assert.equal(withInputReceipt('/compact', msg), '/compact');
    assert.equal(withInputReceipt('relay', { ...msg, raw: { manualIngress: true } }), 'relay');
    assert.equal(withInputReceipt('timer', { ...msg, text: formatAutomatedInput('every', 'timer') }), 'timer');
  });
  it('keeps scheduled and relayed inputs out of human boundaries in both display modes', () => {
    const state = createUnifiedTurnProgressState(1000);
    for (const source of ['every', 'then'] as const) {
      applyUnifiedTurnHistoryUserText(state, formatAutomatedInput(source, '检查进度\n继续执行'));
    }
    const context = '<codelark_source>\n来源会话 ID："monitor"\n当前会话 ID："target"\n</codelark_source>';
    applyUnifiedTurnHistoryUserText(state, `条件已满足\n\n${context}`);
    applyUnifiedTurnHistoryUserText(state, `${context}\n\n实际发送的前置来源`);
    applyUnifiedTurnHistoryUserText(state, 'SDK relay', context);
    assert.equal(state.historyItems.filter(i => i.type === 'markdown' && i.role === 'user').length, 0);
    assert.equal(buildHistoryPage(state.historyItems, { historyItemOffset: 0, historyToolCallOffset: 0 }, () => true).hasMore, false);
    applyUnifiedTurnHistoryUserText(state, '真人追问 /every 现在怎么样了？');
    const page = buildHistoryPage(state.historyItems, { historyItemOffset: 0, historyToolCallOffset: 0 }, () => true);
    assert.equal(page.next.historyItemOffset, 5);
    assert.equal(page.hasMore, true);
    assert.equal(state.historyItems.filter(i => i.type === 'markdown' && i.role === 'user').length, 1);
  });

  it('tracks activity and content response timestamps monotonically', () => {
    const state = createUnifiedTurnProgressState(1000);

    recordUnifiedTurnActivity(state, 900);
    assert.equal(state.lastActivityAtMs, 1000);

    recordUnifiedTurnActivity(state, 1200);
    assert.equal(state.lastActivityAtMs, 1200);

    recordUnifiedTurnContentResponse(state, 1100);
    assert.equal(state.lastActivityAtMs, 1200);
    assert.equal(state.lastContentResponseAtMs, 1100);

    recordUnifiedTurnContentResponse(state, 1300);
    assert.equal(state.lastActivityAtMs, 1300);
    assert.equal(state.lastContentResponseAtMs, 1300);
  });

  it('applies status, task, context, and goal progress updates', () => {
    const state = createUnifiedTurnProgressState(1000);

    applyUnifiedTurnStatusNote(state, '  thinking  ', 1010);
    applyUnifiedTurnTasks(state, [{ text: 'inspect', status: 'in_progress' }], 1020);
    applyUnifiedTurnContextUsage(state, {
      modelContextWindow: 200_000,
      lastTokenUsage: { inputTokens: 80_000, outputTokens: 500 },
    }, 1030);
    applyUnifiedTurnGoalStatus(state, {
      status: 'active',
      objective: 'finish unified turn refactor',
    }, 1040);

    assert.equal(state.statusNote, 'thinking');
    assert.deepEqual(state.taskItems, [{ text: 'inspect', status: 'in_progress' }]);
    assert.equal(state.contextUsage?.lastTokenUsage?.inputTokens, 80_000);
    assert.deepEqual(state.goalStatus, {
      status: 'active',
      objective: 'finish unified turn refactor',
    });
    assert.equal(state.lastActivityAtMs, 1040);
  });

  it('applies shared Codex tool events to the turn tool map', () => {
    const state = createUnifiedTurnProgressState(1000);

    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent(
      'tool-1',
      'Bash',
      'running',
      { input: { command: 'pwd' } },
    ), {
      timestampMs: 1010,
    });
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent(
      'tool-1',
      '',
      'complete',
      { output: '/tmp/project' },
    ), {
      timestampMs: 1020,
    });

    assert.deepEqual(Array.from(state.toolCalls.values()), [{
      id: 'tool-1',
      name: 'Bash',
      status: 'complete',
      input: 'pwd',
      output: '/tmp/project',
      detail: {
        kind: 'exec_command',
        command: 'pwd',
        output: '/tmp/project',
        rawOutput: '/tmp/project',
      },
    }]);
    assert.equal(state.lastActivityAtMs, 1020);
  });

  it('merges unmatched GPT-5.6 patch completion events into the active wrapper tool', () => {
    const state = createUnifiedTurnProgressState(1000);

    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent(
      'custom-call',
      'apply_patch',
      'running',
      {
        structured: {
          kind: 'patch_apply',
          patchText: '*** Begin Patch\n*** Add File: a.txt\n+ok\n*** End Patch',
          files: [{ path: 'a.txt', action: 'add' }],
        },
      },
    ));
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent(
      'exec-generated-call',
      'apply_patch',
      'complete',
      { output: 'A a.txt' },
    ));

    assert.equal(state.toolCalls.size, 1);
    assert.equal(state.toolCalls.get('custom-call')?.status, 'complete');
    assert.equal(state.historyItems.length, 1);
    assert.equal(state.historyItems[0]?.type === 'tool_panel' ? state.historyItems[0].tools.length : 0, 1);
  });

  it('ignores unmatched nested completion events while an orchestration wrapper is active', () => {
    const state = createUnifiedTurnProgressState(1000);
    const orchestration = {
      kind: 'orchestration' as const,
      calls: [
        { name: 'exec_command', detail: { kind: 'exec_command' as const, command: 'pwd' } },
        { name: 'apply_patch', detail: { kind: 'patch_apply' as const } },
      ],
    };

    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent(
      'custom-multi-call',
      'tools × 2',
      'running',
      { structured: orchestration },
    ));
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent(
      'exec-generated-call',
      'apply_patch',
      'complete',
      { output: 'A a.txt' },
    ));

    assert.equal(state.toolCalls.size, 1);
    assert.equal(state.toolCalls.get('custom-multi-call')?.status, 'running');
    assert.deepEqual(state.toolCalls.get('custom-multi-call')?.detail, orchestration);
    assert.equal(state.historyItems.length, 1);
  });

  it('reduces stream events into a strict append-only interleaved history', () => {
    const state = createUnifiedTurnProgressState(1000);

    assert.equal(state.historyItems.length, 0);

    applyUnifiedTurnHistoryUserText(state, '用户输入');
    applyUnifiedTurnHistorySystemText(state, '系统事件');
    applyUnifiedTurnHistoryModelText(state, '模型输出一');
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent('tool-1', 'exec_command', 'running'));
    applyUnifiedTurnHistoryModelText(state, '模型输出二');
    applyUnifiedTurnHistoryModelText(state, '模型输出三');
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent('tool-2', 'apply_patch', 'complete'));

    assert.deepEqual(state.historyItems.map((item) => item.type), [
      'markdown',
      'markdown',
      'markdown',
      'tool_panel',
      'markdown',
      'markdown',
      'tool_panel',
    ]);
    assert.equal(state.historyItems[0]?.type === 'markdown' ? state.historyItems[0].role : '', 'user');
    assert.equal(state.historyItems[0]?.type === 'markdown' ? state.historyItems[0].content : '', '用户输入');
    assert.equal(state.historyItems[1]?.type === 'markdown' ? state.historyItems[1].role : '', 'system');
    assert.equal(state.historyItems[1]?.type === 'markdown' ? state.historyItems[1].content : '', '系统事件');
    assert.equal(state.historyItems[2]?.type === 'markdown' ? state.historyItems[2].content : '', '模型输出一');
    assert.deepEqual(
      state.historyItems[3]?.type === 'tool_panel'
        ? state.historyItems[3].tools.map((tool) => tool.id)
        : [],
      ['tool-1'],
    );
    assert.equal(state.historyItems[4]?.type === 'markdown' ? state.historyItems[4].content : '', '模型输出二');
    assert.equal(state.historyItems[5]?.type === 'markdown' ? state.historyItems[5].content : '', '模型输出三');
    assert.deepEqual(
      state.historyItems[6]?.type === 'tool_panel'
        ? state.historyItems[6].tools.map((tool) => tool.id)
        : [],
      ['tool-2'],
    );
  });

  it('preserves whitespace across every snapshot boundary and repeated snapshots', () => {
    const samples = [
      'This sample keeps the spaces.',
      'First paragraph.\n\nSecond paragraph with **bold words** and `inline code`.',
      'Example:\n```python\ndef sample():\n    return 1\n```\nDone.',
      'Columns:\nleft\tright  \nnext line',
      '中文与 English words 混排。',
    ];
    for (const sample of samples) {
      const state = createUnifiedTurnProgressState(1000);
      for (let i = 1; i <= sample.length; i++) {
        const snapshot = sample.slice(0, i);
        applyUnifiedTurnHistoryModelTextSnapshot(state, snapshot);
        applyUnifiedTurnHistoryModelTextSnapshot(state, snapshot);
        const actual = state.historyItems.flatMap(item => item.type === 'markdown' && item.role === 'assistant' ? [item.content] : []).join('');
        assert.equal(actual, snapshot, `snapshot boundary ${i} in ${JSON.stringify(sample)}`);
      }
    }
  });

  it('keeps word separators arriving with the next word or as whitespace-only deltas', () => {
    for (const snapshots of [
      ['This sample', 'This sample keeps', 'This sample keeps the spaces.'],
      ['This sample', 'This sample ', 'This sample keeps', 'This sample keeps ', 'This sample keeps the spaces.'],
    ]) {
      const state = createUnifiedTurnProgressState(1000);
      for (const snapshot of snapshots) applyUnifiedTurnHistoryModelTextSnapshot(state, snapshot);
      assert.deepEqual(state.historyItems, [{ type: 'markdown', role: 'assistant', content: 'This sample keeps the spaces.', streaming: true }]);
    }
  });

  it('extends SDK full-text snapshots until a tool starts, then appends following text after the tool panel', () => {
    const state = createUnifiedTurnProgressState(1000);

    applyUnifiedTurnHistoryModelTextSnapshot(state, '模型');
    applyUnifiedTurnHistoryModelTextSnapshot(state, '模型输出');
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent('tool-1', 'exec_command', 'running'));
    applyUnifiedTurnHistoryModelTextSnapshot(state, '模型输出\n\n第二段');

    assert.deepEqual(state.historyItems.map((item) => item.type), [
      'markdown',
      'tool_panel',
      'markdown',
    ]);
    assert.equal(state.historyItems[0]?.type === 'markdown' ? state.historyItems[0].content : '', '模型输出');
    assert.deepEqual(
      state.historyItems[1]?.type === 'tool_panel'
        ? state.historyItems[1].tools.map((tool) => tool.id)
        : [],
      ['tool-1'],
    );
    assert.equal(state.historyItems[2]?.type === 'markdown' ? state.historyItems[2].content : '', '第二段');
  });

  it('buffers a whitespace-only delta arriving right after a tool panel instead of creating an empty item', () => {
    const state = createUnifiedTurnProgressState(1000);
    applyUnifiedTurnHistoryModelTextSnapshot(state, '第一段');
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent('tool-1', 'exec_command', 'running'));
    applyUnifiedTurnHistoryModelTextSnapshot(state, '第一段\n\n');
    assert.deepEqual(state.historyItems.map((item) => item.type), ['markdown', 'tool_panel']);

    // Once the next text chunk arrives the paragraph break is still rendered.
    applyUnifiedTurnHistoryModelTextSnapshot(state, '第一段\n\n第二段');
    assert.deepEqual(state.historyItems.map((item) => item.type), ['markdown', 'tool_panel', 'markdown']);
    assert.equal(state.historyItems[2]?.type === 'markdown' ? state.historyItems[2].content : '', '第二段');
  });

  it('treats a leading-whitespace first snapshot as not started yet', () => {
    const state = createUnifiedTurnProgressState(1000);
    applyUnifiedTurnHistoryModelTextSnapshot(state, '\n');
    assert.deepEqual(state.historyItems, []);
    applyUnifiedTurnHistoryModelTextSnapshot(state, '\nHello world');
    assert.deepEqual(state.historyItems, [{ type: 'markdown', role: 'assistant', content: 'Hello world', streaming: true }]);
  });

  it('replaces a non-prefix assistant snapshot while preserving tool history', () => {
    const state = createUnifiedTurnProgressState(1000);

    applyUnifiedTurnHistoryModelTextSnapshot(state, '最终问候\n\n内部摘要');
    applyUnifiedTurnToolEvent(state, codexTurnEventFromSdkToolEvent('tool-1', 'exec_command', 'complete'));
    applyUnifiedTurnHistoryModelTextSnapshot(state, '最终问候');

    assert.deepEqual(state.historyItems.map((item) => item.type), ['tool_panel', 'markdown']);
    assert.equal(state.historyItems[1]?.type === 'markdown' ? state.historyItems[1].content : '', '最终问候');
  });

  it('preserves a thinking history item while replacing an assistant snapshot', () => {
    const state = createUnifiedTurnProgressState(1000);

    applyUnifiedTurnHistoryModelTextSnapshot(state, '最终问候\n\n**简短思考标题**');
    applyUnifiedTurnHistoryMarkdown(state, 'thinking', '**简短思考标题**');
    applyUnifiedTurnHistoryModelTextSnapshot(state, '最终问候');

    assert.deepEqual(state.historyItems, [
      { type: 'markdown', role: 'thinking', content: '**简短思考标题**' },
      { type: 'markdown', role: 'assistant', content: '最终问候', streaming: true },
    ]);
  });
});
