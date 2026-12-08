import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { StreamingHistoryItem } from '../../../../domain/progress.js';
import { selectConciseWindow } from '../../../../channels/feishu/concise-window.js';
import { _testOnly } from '../../../../channels/feishu/adapter.js';
import { conciseHistory } from '../../../../bridge/turn/concise.js';
import { parseCodexInternalControlEvent } from '../../../../runtime/codex/session-index/internal-control-events.js';

const note = (text: string): StreamingHistoryItem => ({ type: 'markdown', role: 'assistant', content: text });
const tool = (id: string, status: 'running' | 'complete' | 'error' = 'complete', output = id): StreamingHistoryItem => ({
  type: 'tool_panel', tools: [{ id, name: 'exec_command', status, input: `echo ${id}`, output, showOutput: true }],
});
const render = (historyItems: StreamingHistoryItem[], extras = {}) => _testOnly.buildStreamingCardRender({
  content: '', tasksText: '', statusText: '已运行 10m', tools: [], actionRows: [],
  metadata: { concise: true, title: 'Test', userPrompt: { text: 'USER_PROMPT' }, toolCallCount: 42 }, historyItems, ...extras,
});

it('keeps chronological text and whole tool units without mutating source history', () => {
  const history = [note('plan'), tool('first'), note('finding'), tool('second')];
  const original = JSON.stringify(history);
  const window = selectConciseWindow(history, items => items.length <= 3);
  assert.deepEqual(window.items, history.slice(1));
  assert.equal(JSON.stringify(history), original);
  assert.equal(window.evicted.has('text:0'), true);
});

it('pins running tools and does not resurrect evicted content after payload shrinks', () => {
  const history = [tool('running', 'running'), note('old'), tool('done'), note('latest')];
  const first = selectConciseWindow(history, items => items.length <= 2);
  assert.deepEqual(first.items, [history[0], history[3]]);
  const next = selectConciseWindow(history, () => true, first.evicted);
  assert.deepEqual(next.items, first.items);
});

it('bounds an oversized Chinese tool result and keeps its source complete', () => {
  const history = [tool('huge', 'running', '中文😀'.repeat(18000) + 'OUTPUT_END')];
  const result = render(history);
  assert.ok(Buffer.byteLength(JSON.stringify(result.body)) < 30000);
  assert.match(JSON.stringify(result.body), /预览已截断|显示 \d+\/\d+ 字符/);
  assert.match(JSON.stringify(history), /OUTPUT_END/);
  assert.equal(result.hasMore, false);
});

it('summarizes excessive concurrency without creating continuation pages', () => {
  const history = Array.from({ length: 200 }, (_, i) => tool(String(i), 'running'));
  const result = render(history);
  assert.match(JSON.stringify(result.body), /200 项工具调用/);
  assert.ok(result.componentCount <= 200);
  assert.ok(Buffer.byteLength(JSON.stringify(result.body)) < 30000);
  assert.equal(result.hasMore, false);
});

it('retains recent process on completion and paginates a long final answer losslessly', () => {
  const short = conciseHistory('FINAL', undefined, [note('COMMENTARY'), tool('last'), note('FINAL')]);
  const result = render(short);
  assert.match(JSON.stringify(result.body), /COMMENTARY/);
  assert.match(JSON.stringify(result.body), /echo last/);
  assert.equal(short.filter(item => item.type === 'markdown' && item.content === 'FINAL').length, 1);
  const answer = Array.from({ length: 1600 }, (_, i) => `ANSWER_${i} 中文😀`).join('\n');
  const history = conciseHistory(answer, undefined, [note('COMMENTARY'), tool('last')]);
  const parts: string[] = [];
  let cursor = {};
  for (let i = 0; i < 100; i++) {
    const page = render(history, cursor);
    assert.ok(Buffer.byteLength(JSON.stringify(page.body)) < 30000);
    parts.push(...(page.historyItems || []).flatMap(item => item.type === 'markdown' && item.variant === 'final_response' ? [item.content] : []));
    if (!page.hasMore) break;
    assert.ok(page.next);
    cursor = page.next;
  }
  assert.equal(parts.join(''), answer);
});

it('reselects recent process once when a streamed answer becomes the reserved final reply', () => {
  const conciseEvicted = new Set<string>();
  const history = [note('OLD_NOTE'), tool('latest-tool'), { ...note('FINAL_STREAM '.repeat(5000)), streaming: true }];
  render(history, { conciseEvicted });
  assert.ok(conciseEvicted.has('tool:latest-tool'));
  const terminal = conciseHistory('FINAL', undefined, history.slice(0, -1));
  const result = render(terminal, { conciseEvicted });
  assert.match(JSON.stringify(result.body), /latest-tool/);
  assert.ok(conciseEvicted.has('terminal'));
  const frozen = new Set(conciseEvicted);
  render(terminal, { conciseEvicted });
  assert.deepEqual(conciseEvicted, frozen);
});

it('rejects a card whose metadata alone exhausts its budget', () => {
  assert.throws(() => selectConciseWindow([note('text')], () => false), /metadata/);
});

it('reserves progress capacity when prompt and goal are each larger than a card', () => {
  const result = render([note('CURRENT_PROGRESS')], { metadata: { concise: true,
    userPrompt: { text: '用户问题'.repeat(10000) }, goalStatus: { status: 'active', objective: '目标内容'.repeat(10000) } } });
  const json = JSON.stringify(result.body);
  assert.ok(Buffer.byteLength(json) < 30000);
  assert.match(json, /CURRENT_PROGRESS/);
  assert.match(json, /预览已截断/);
});

it('recognizes user_goal controls without hiding ordinary commentary or quoted control text', () => {
  assert.equal(parseCodexInternalControlEvent('<codex_internal_context source="user_goal">User set goal status: active.</codex_internal_context>')?.display, 'hidden');
  assert.equal(parseCodexInternalControlEvent('解释这段内容：<codex_internal_context source="user_goal">text</codex_internal_context>'), null);
  assert.equal(parseCodexInternalControlEvent('我会先检查日志，再核对调用链。'), null);
});

it('includes real runtime labels, prompt, goal, details controls and status in the native card budget', () => {
  const metadata = { concise: true, title: '[codelark]codelark-dev',
    tags: ['bridge_id:185758ab', 'mirror', 'codex', 'effort:high', 'model:gpt-6-astra'],
    toolDetailsId: 'a'.repeat(32), userPrompt: { text: '用户问题'.repeat(300) },
    goalStatus: { status: 'active', objective: '目标内容'.repeat(300) } };
  const result = render([tool('running', 'running', '中文工具输出'.repeat(300))], { metadata,
    statusText: '23:40 · 已运行 3m20s · 上次响应 0s · Context 187k(77%) · ↑187k ↓0.2k' });
  assert.ok(Buffer.byteLength(JSON.stringify(result.body)) < 30000);
  assert.ok(result.componentCount <= 200);
  assert.match(JSON.stringify(result.body), /running/);
  assert.equal(result.hasMore, false);
});
