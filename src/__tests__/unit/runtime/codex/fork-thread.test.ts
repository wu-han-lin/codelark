import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readCodexForkPrefix } from '../../../../runtime/codex/fork-thread.js';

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
