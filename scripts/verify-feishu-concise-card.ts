// 功能：用 dev-debug 应用真实验证 concise 卡片，用户身份回读，不重启 Bridge 或运行模型。
// 参数：证据目录。示例：CODELARK_HOME=~/.codelark-dev-debug node --import tsx scripts/verify-feishu-concise-card.ts work/concise-card-live
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@larksuiteoapi/node-sdk';
import { createConfigService } from '../src/configuration/service.js';
import { FeishuAdapter, _testOnly as feishu } from '../src/channels/feishu/adapter.js';
import { deliverResponse } from '../src/channels/delivery/feedback.js';
import { createMirrorFeedbackController } from '../src/bridge/mirror/feedback-controller.js';
import { createMirrorSubscription } from '../src/bridge/mirror/subscription-state.js';
import { consumeMirrorRecords } from '../src/bridge/mirror/turns.js';
import type { BridgeMirrorRecord } from '../src/runtime/contracts.js';

assert.equal(process.env.CODELARK_HOME, '/home/tiger/.codelark-dev-debug');
assert.equal(process.argv.length, 3, 'Required: <evidence-directory>');
const output = path.resolve(process.argv[2]!);
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const statePath = path.join(output, 'state.json');
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8'))
  : { runId: crypto.randomUUID(), results: {}, pending: [] };
const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
save();
async function once<T>(key: string, action: () => Promise<T>): Promise<T> {
  if (key in state.results) return state.results[key];
  assert.ok(!state.pending.includes(key), `Inspect incomplete action before retry: ${key}`);
  state.pending.push(key); save();
  const value = await action();
  state.results[key] = value;
  state.pending = state.pending.filter((item: string) => item !== key); save();
  console.log(JSON.stringify({ stage: key, status: 'passed' }));
  return value;
}
const exec = promisify(execFile);
async function cli(args: string[]): Promise<any> {
  const { stdout } = await exec('lark-cli', ['--profile', 'dev-debug', ...args, '--json'], {
    env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
    timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}
async function user(args: string[]): Promise<any> {
  const envelope = await cli([...args, '--as', 'user']);
  assert.equal(envelope.ok, true); assert.equal(envelope.identity, 'user');
  return envelope.data;
}
const auth = await cli(['auth', 'status', '--verify']);
const identity = auth.data || auth;
assert.equal(identity.appId, 'cli_aa361b62033adbe8');
assert.equal(identity.verified, true);
assert.equal(identity.identities.user.openId, 'ou_3f5ac225f71251d1c86be4ab3e6cbd2c');
const channel = createConfigService({ migrate: false }).snapshot().config.channels
  .find(c => c.provider === 'feishu' && c.config.appId === identity.appId);
assert.ok(channel);
const adapter = new FeishuAdapter(channel);
const mutable = adapter as unknown as { restClient: Client; running: boolean; botName: string };
mutable.restClient = new Client({ appId: String(channel.config.appId), appSecret: String(channel.config.appSecret),
  httpInstance: feishu.buildHttpInstanceWithEnvProxy('feishu') });
mutable.running = true;
mutable.botName = '实验分析';
const group = await once('create-group', () => adapter.createGroupChat({
  name: `dev-debug-concise-card-${state.runId.slice(0, 8)}`, ownerUserId: identity.identities.user.openId,
}));
await once('members', async () => {
  const members = await user(['im', '+chat-members-list', '--chat-id', group.chatId, '--page-all']);
  assert.ok(members.users.some((u: any) => u.member_id === identity.identities.user.openId));
  assert.ok(members.bots.some((b: any) => b.app_id === identity.appId));
  return members;
});
async function messages(): Promise<any[]> {
  const data = await user(['im', '+chat-messages-list', '--chat-id', group.chatId,
    '--order', 'asc', '--page-size', '50', '--page-all', '--no-reactions']);
  assert.equal(data.has_more, false);
  return data.messages.filter((m: any) => !m.deleted && m.msg_type !== 'system');
}
let enabled = true;
const controller = createMirrorFeedbackController({
  getAdapter: () => adapter, getConciseMode: () => enabled, getThreadTitle: () => 'Concise 卡片验收',
  getRuntimeTags: () => ['codex', 'effort:high', 'model:gpt-6-astra'],
  nowIso: () => new Date().toISOString(), eventBatchLimit: 10,
  deliverResponse,
});
const subscription = createMirrorSubscription({ sessionId: `concise-card-${state.runId}`, threadId: 'render-only',
  bindingId: `concise-card-${state.runId}`, channelType: channel.id, chatId: group.chatId,
  filePath: '', lastDeliveredAt: null });
let serial = 0;
function consume(...events: Partial<BridgeMirrorRecord>[]) {
  // Non-native signatures deliberately prevent synthetic fork checkpoints from being persisted.
  return consumeMirrorRecords(subscription, events.map(e => ({ signature: `render-${++serial}`,
    timestamp: new Date().toISOString(), type: 'message' as const, content: '', ...e })), controller.hooks);
}
async function waitCard(label: string, predicate: (m: any) => boolean): Promise<any> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const all = await messages();
    fs.writeFileSync(path.join(output, `${label}.json`), JSON.stringify(all, null, 2), { mode: 0o600 });
    const card = all.find(predicate);
    if (card) return card;
    await delay(1500);
  }
  throw new Error(`User readback did not reach ${label}; inspect saved evidence`);
}
await once('single-card-lifecycle', async () => {
  consume({ type: 'task_started', turnId: 'normal' }, { role: 'user', content: 'PRIVATE_PROMPT' },
    { role: 'commentary', content: 'PRIVATE_PROGRESS' },
    { type: 'reasoning', reasoningKind: 'summary', content: 'PRIVATE_THOUGHT' });
  const first = await waitCard('count-0', m => m.content.includes('工具调用 · 0 (concise模式'));
  consume({ type: 'tool_started', toolId: 'a', toolName: 'shell', toolInput: { command: 'PRIVATE_COMMAND' } });
  const one = await waitCard('count-1', m => m.content.includes('工具调用 · 1 (concise模式'));
  assert.equal(one.message_id, first.message_id);
  consume({ type: 'tool_finished', toolId: 'a', toolName: 'shell', content: 'PRIVATE_OUTPUT' },
    { type: 'tool_started', toolId: 'b', toolName: 'read' });
  const two = await waitCard('count-2', m => m.content.includes('工具调用 · 2 (concise模式'));
  assert.equal(two.message_id, first.message_id);
  for (const card of [first, one, two]) assert.doesNotMatch(card.content, /PRIVATE_|历史记录|拼命工作|Thinking|思考中|处理中/);
  await controller.deliverMirrorTurns(subscription, consume({ type: 'task_complete', content: 'FINAL_CONCISE_ANSWER' }));
  const final = await waitCard('final', m => m.message_id === first.message_id && m.content.includes('FINAL_CONCISE_ANSWER'));
  assert.doesNotMatch(final.content, /PRIVATE_|拼命工作|历史记录/);
  assert.match(final.content, /工具调用 · 2 \(concise模式, 不可展开, \/concise off切回\)/);
  assert.match(final.content, /已运行/);
  assert.match(final.content, /model:gpt-6-astra/);
  assert.equal((await messages()).length, 1, 'Progress must update one card without extra messages');
  return { first, one, two, final };
});
for (const status of ['error', 'interrupted'] as const) await once(status, async () => {
  consume({ type: 'task_started', turnId: status }, { role: 'commentary', content: 'PRIVATE_UNFINISHED' },
    { type: 'tool_started', toolId: status, toolName: 'shell' });
  await controller.deliverMirrorTurns(subscription, consume({ type: status === 'error' ? 'task_complete' : 'task_aborted',
    ...(status === 'error' ? { isError: true, errorText: 'ACTUAL_FAILURE' } : {}) }));
  const card = await waitCard(status, m => m.content.includes(status === 'error' ? 'ACTUAL_FAILURE' : '已停止'));
  assert.doesNotMatch(card.content, /PRIVATE_|拼命工作|历史记录/);
  return card;
});
await once('full-mode', async () => {
  enabled = false;
  consume({ type: 'task_started', turnId: 'full' }, { role: 'user', content: 'FULL_PROMPT' },
    { role: 'commentary', content: 'FULL_PROGRESS' }, { type: 'tool_started', toolId: 'full-tool', toolName: 'shell',
      toolInput: { command: 'echo FULL_COMMAND' } });
  await waitCard('full-running', m => m.content.includes('FULL_PROGRESS') && m.content.includes('FULL_COMMAND'));
  await controller.deliverMirrorTurns(subscription, consume({ role: 'assistant', content: 'FULL_FINAL' },
    { type: 'task_complete', content: 'FULL_FINAL' }));
  const card = await waitCard('full-final', m => m.content.includes('FULL_FINAL'));
  assert.match(card.content, /FULL_PROGRESS/); assert.match(card.content, /历史记录/);
  return card;
});
await once('heartbeat-and-reenable', async () => {
  enabled = true;
  consume({ type: 'task_started', turnId: 'heartbeat' });
  const first = await waitCard('heartbeat-start', m => m.content.includes('工具调用 · 0 (concise模式'));
  await delay(2500);
  controller.refreshMirrorStreamingStatus(subscription, Date.now(), { idleStartMs: 0, heartbeatMs: 1000 });
  const heartbeat = await waitCard('heartbeat-tick', m => m.message_id === first.message_id && /已运行 [1-9]\d*s/.test(m.content));
  assert.doesNotMatch(heartbeat.content, /Thinking|处理中|历史记录/);
  await controller.deliverMirrorTurns(subscription, consume({ role: 'assistant', content: 'HEARTBEAT_DONE' },
    { type: 'task_complete', content: 'HEARTBEAT_DONE' }));
  const final = await waitCard('heartbeat-final', m => m.message_id === first.message_id && m.content.includes('HEARTBEAT_DONE'));
  assert.doesNotMatch(final.content, /拼命工作中|历史记录/);
  assert.match(final.content, /工具调用 · 0/);
  return { first, heartbeat, final };
});
console.log(JSON.stringify({ ok: true, scope: 'Real Feishu render/readback with synthetic runtime events; no Bridge restart or model run',
  chatId: group.chatId, url: `https://applink.feishu.cn/client/chat/open?openChatId=${group.chatId}`, output }));
