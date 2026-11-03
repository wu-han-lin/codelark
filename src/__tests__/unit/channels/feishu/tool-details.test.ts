import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { ToolDetailsStore, toolDetailsId } from '../../../../storage/tool-details.js';
import { ToolDetailsController } from '../../../../channels/feishu/tool-details.js';
import { FeishuAdapter } from '../../../../channels/feishu/adapter.js';

function fixture(t: { after(fn: () => void): void }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-details-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new ToolDetailsStore(directory);
  const id = toolDetailsId('feishu', 'chat', directory);
  store.saveSnapshot(id, { channelType: 'feishu', chatId: 'chat', updatedAt: Date.now(), status: 'running',
    tools: [{ id: 'tool', name: 'exec_command', status: 'complete', input: 'echo DETAILS', output: 'DETAILS' }] });
  store.bindMessage(id, 'source');
  const sent: any[] = [];
  const updated: any[] = [];
  const transport = {
    reply: async (chatId: string, messageId: string, card: any, uuid: string) => {
      sent.push({ chatId, messageId, card, uuid }); return 'details';
    },
    update: async (messageId: string, card: any) => { updated.push({ messageId, card }); },
  };
  const controller = new ToolDetailsController(store, 'feishu', transport);
  const open = () => controller.handle(`clk-tools:${id}:open`, 'chat', 'source');
  const click = (action: string) => controller.handle(`clk-tools:${id}:${store.readView(id)!.version}:${action}`, 'chat', 'details');
  return { directory, store, id, sent, updated, transport, controller, open, click };
}

it('creates one reply lazily, deduplicates concurrent clicks and survives restart', async t => {
  const f = fixture(t);
  assert.equal(f.store.readView(f.id), null);
  await Promise.all([f.open(), f.open(), f.open()]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].messageId, 'source');
  assert.match(JSON.stringify(f.sent[0].card), /DETAILS/);
  const restarted = new ToolDetailsController(new ToolDetailsStore(f.directory), 'feishu', f.transport);
  await restarted.handle(`clk-tools:${f.id}:open`, 'chat', 'source');
  assert.equal(f.sent.length, 1);
  assert.equal(f.updated.length, 3);
});

it('freezes running details until refresh and rejects delayed old page events', async t => {
  const f = fixture(t);
  await f.open();
  const oldVersion = f.store.readView(f.id)!.version;
  const latest = f.store.readSnapshot(f.id)!;
  latest.status = 'completed';
  latest.tools.push({ id: 'new', name: 'read', status: 'complete', output: 'NEW_OUTPUT' });
  f.store.saveSnapshot(f.id, latest);
  await f.open();
  assert.doesNotMatch(JSON.stringify(f.updated.at(-1)), /NEW_OUTPUT/);
  await f.click('refresh');
  assert.match(JSON.stringify(f.updated.at(-1)), /NEW_OUTPUT/);
  assert.equal(f.store.readView(f.id)!.snapshot.status, 'completed');
  const count = f.updated.length;
  await f.controller.handle(`clk-tools:${f.id}:${oldVersion}:0`, 'chat', 'details');
  assert.equal(f.updated.length, count);
  assert.equal(f.sent.length, 1);
});

it('splits a very long tool output without dropping its end and keeps every page within the payload budget', async t => {
  const f = fixture(t);
  const snapshot = f.store.readSnapshot(f.id)!;
  const output = Array.from({ length: 1000 }, (_, index) => `UNIQUE_LINE_${String(index).padStart(4, '0')} 中文😀 output <tag> \\`).join('\n') + '\nTOOL_OUTPUT_END';
  snapshot.tools[0]!.output = JSON.stringify({ output: output.slice(0, 200) });
  snapshot.tools[0]!.detail = { kind: 'exec_command', command: 'node test.js', output };
  f.store.saveSnapshot(f.id, snapshot);
  await f.open();
  const cards = [f.sent[0].card];
  for (let index = 1; f.store.readView(f.id)!.cursors.length > index; index++) {
    assert.ok(index < 100);
    await f.click(String(index));
    cards.push(f.updated.at(-1).card);
  }
  assert.ok(cards.length > 2);
  for (const card of cards) assert.ok(Buffer.byteLength(JSON.stringify(card)) <= 18000);
  assert.match(JSON.stringify(cards.at(-1)), /TOOL_OUTPUT_END/);
  for (let index = 0; index < 1000; index++) assert.ok(JSON.stringify(cards).includes(`UNIQUE_LINE_${String(index).padStart(4, '0')}`));
  await f.click('0');
  assert.deepEqual(f.updated.at(-1).card, cards[0]);
  assert.equal(f.sent.length, 1);
});

it('preserves long process messages around tools in frozen, paginated details', async t => {
  const f = fixture(t);
  const snapshot = f.store.readSnapshot(f.id)!;
  const text = Array.from({ length: 1000 }, (_, i) => `COMMENT_${i} 中文说明`).join('\n');
  snapshot.history = [
    { type: 'markdown', role: 'assistant', content: text },
    { type: 'tool_panel', tools: snapshot.tools },
    { type: 'markdown', role: 'assistant', content: 'AFTER_TOOL' },
  ];
  f.store.saveSnapshot(f.id, snapshot);
  await f.open();
  const cards = [f.sent[0].card];
  for (let i = 1; f.store.readView(f.id)!.cursors.length > i; i++) {
    assert.ok(i < 100);
    await f.click(String(i));
    cards.push(f.updated.at(-1).card);
  }
  const serialized = JSON.stringify(cards);
  for (let i = 0; i < 1000; i++) assert.ok(serialized.includes(`COMMENT_${i}`));
  assert.ok(serialized.indexOf('COMMENT_999') < serialized.indexOf('echo DETAILS'));
  assert.ok(serialized.indexOf('echo DETAILS') < serialized.indexOf('AFTER_TOOL'));
  for (const card of cards) assert.ok(Buffer.byteLength(JSON.stringify(card)) <= 18000);
});

it('rejects cross-chat, cross-app, unrelated source and forged page requests', async t => {
  const f = fixture(t);
  await assert.rejects(f.controller.handle(`clk-tools:${f.id}:open`, 'other', 'source'), /当前群/);
  await assert.rejects(f.controller.handle(`clk-tools:${f.id}:open`, 'chat', 'unrelated'), /不匹配/);
  await assert.rejects(new ToolDetailsController(f.store, 'other-app', f.transport).handle(`clk-tools:${f.id}:open`, 'chat', 'source'), /当前群/);
  await f.open();
  await assert.rejects(f.click('999999'), /页码无效/);
  await assert.rejects(f.controller.handle(`clk-tools:${f.id}:${f.store.readView(f.id)!.version}:0`, 'chat', 'source'), /不匹配/);
  assert.equal(f.sent.length, 1);
});

it('reuses persisted delivery UUID after an ambiguous send failure', async t => {
  const f = fixture(t);
  let failed = false;
  const uuids: string[] = [];
  const controller = new ToolDetailsController(f.store, 'feishu', { ...f.transport,
    reply: async (_chat, _parent, _card, uuid) => {
      uuids.push(uuid);
      if (!failed) { failed = true; throw new Error('timeout after send'); }
      return 'details';
    },
  });
  await assert.rejects(controller.handle(`clk-tools:${f.id}:open`, 'chat', 'source'), /timeout/);
  await controller.handle(`clk-tools:${f.id}:open`, 'chat', 'source');
  assert.equal(uuids.length, 2);
  assert.equal(uuids[0], uuids[1]);
});

it('acknowledges view actions before network work and never enqueues Agent input', async () => {
  const adapter = new FeishuAdapter();
  const internal = adapter as any;
  let viewed = false;
  internal.toolDetailsController = { handle: async () => { viewed = true; } };
  internal.enqueueInboundMessage = () => assert.fail('view action entered Agent routing');
  const response = await internal.handleCardAction({ action: { value: { callback_data: `clk-tools:${'a'.repeat(32)}:open` } },
    context: { open_chat_id: 'chat', open_message_id: 'source' }, operator: { open_id: 'user' } });
  assert.equal(response.toast.type, 'info');
  assert.equal(viewed, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(viewed, true);
  assert.equal(internal.lastIncomingMessageId.size, 0);
});
