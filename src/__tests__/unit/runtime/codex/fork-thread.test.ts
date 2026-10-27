import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createCodexForkSnapshot, readCodexForkPrefix } from '../../../../runtime/codex/fork-thread.js';

it('gives a paginated snapshot its own storage identity without rewriting conversation records', () => {
  const meta = { type: 'session_meta', timestamp: '2026-10-27', ordinal: 0,
    payload: { id: 'source', session_id: 'source', history_mode: 'paginated', cwd: '/repo', base_instructions: { text: 'retain instructions' } } };
  const tail = '\n' + JSON.stringify({ type: 'compacted', payload: { replacement_history: [{ type: 'message', role: 'user', content: 'source' }] } })
    + '\n' + JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'source', output: 'keep source unchanged' } }) + '\n';
  const prefix = JSON.stringify(meta) + tail;
  const first = createCodexForkSnapshot(prefix, 'source');
  const second = createCodexForkSnapshot(prefix, 'source');
  assert.notEqual(first.threadId, 'source');
  assert.notEqual(first.threadId, second.threadId);
  assert.match(first.threadId, /^[a-f0-9-]{36}$/);
  const actualMeta = JSON.parse(first.content.split('\n')[0]!);
  const { history_mode: _, ...payload } = meta.payload;
  assert.deepEqual(actualMeta, { ...meta, payload: { ...payload, id: first.threadId, session_id: first.threadId } });
  assert.equal(first.content.slice(first.content.indexOf('\n')), tail);
  assert.equal(prefix, JSON.stringify(meta) + tail);
  assert.throws(() => createCodexForkSnapshot(prefix, 'other'), /session_meta/);
});

it('also isolates legacy rollouts without adding paginated fields', () => {
  const prefix = JSON.stringify({ type: 'session_meta', payload: { id: 'legacy' } }) + '\n';
  const snapshot = createCodexForkSnapshot(prefix, 'legacy');
  assert.deepEqual(JSON.parse(snapshot.content).payload, { id: snapshot.threadId });
});

it('fork prefix retains native compaction and tools but excludes later user input, including in the same turn', () => {
  const rows = [
    { type: 'session_meta', payload: { id: 'source-thread' } },
    { type: 'compacted', payload: { message: 'earlier context', replacement_history: [] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'A' }] } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'tool', name: 'read_file', arguments: '{}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'tool', output: 'file contents' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer A' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'B' }] } },
  ].map((row) => JSON.stringify(row));
  const file = path.join(process.env.CODELARK_HOME!, 'fork-source.jsonl');
  const input = rows.join('\n') + '\n{"partial":';
  fs.writeFileSync(file, input);
  const signature = crypto.createHash('sha1').update(rows[5]!).digest('hex');
  assert.equal(readCodexForkPrefix(file, 'source-thread', signature), rows.slice(0, 6).join('\n') + '\n');
  assert.equal(fs.readFileSync(file, 'utf8'), input);
  assert.throws(() => readCodexForkPrefix(file, 'different-thread', signature), /不一致/);
  assert.throws(() => readCodexForkPrefix(file, 'source-thread', 'a'.repeat(40)), /找不到.*边界/);
  fs.writeFileSync(file, rows[0] + '\n{broken}\n' + rows[5] + '\n');
  assert.throws(() => readCodexForkPrefix(file, 'source-thread', signature), SyntaxError);
});
