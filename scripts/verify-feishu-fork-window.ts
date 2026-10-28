// 功能：在已有 dev-debug 隔离测试群验证转发窗口和完整原生记忆，保留群及用户身份读回证据。
// 参数：源会话 ID、证据目录。通过公开 CLI 触发默认 /fork，不冒充飞书用户入站。
// 示例：CODELARK_HOME=~/.codelark-dev-debug CODEX_HOME=~/.codex-codelark-dev-debug node --import tsx scripts/verify-feishu-fork-window.ts <session-id> work/fork-window-live
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@larksuiteoapi/node-sdk';
import { createConfigService } from '../src/configuration/service.js';
import { FeishuAdapter } from '../src/channels/feishu/adapter.js';
import { getSessionCodexThreadId } from '../src/domain/session-runtime.js';
import { getCodexSessionByThreadId } from '../src/runtime/codex/session-index.js';
import type { BridgeSession, ChannelChat } from '../src/domain/index.js';
import type { CardForkCheckpoint } from '../src/storage/card-fork-checkpoints.js';

const [sourceId, outputArg] = process.argv.slice(2);
assert.ok(sourceId && outputArg, 'Required: <source-session-id> <evidence-directory>');
const output = path.resolve(outputArg);
const home = '/home/tiger/.codelark-dev-debug';
assert.equal(process.env.CODELARK_HOME, home);
assert.equal(process.env.CODEX_HOME, '/home/tiger/.codex-codelark-dev-debug');
const read = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;
const sessions = () => Object.values(read<Record<string, BridgeSession>>(`${home}/data/sessions.json`));
const bindings = () => Object.values(read<Record<string, ChannelChat>>(`${home}/data/channel-chats.json`));
const session = (id: string) => { const result = sessions().find(s => s.id === id); assert.ok(result); return result; };
const source = session(sourceId);
assert.ok(source.name?.includes('dev-debug-fork-'), 'Use only the existing isolated fork test source');
const sourceBinding = bindings().find(b => b.bridgeSessionId === sourceId);
assert.ok(sourceBinding);
const channel = createConfigService({ migrate: false }).snapshot().config.channels.find(c => c.id === sourceBinding.channelType);
assert.ok(channel);
const config = channel.config as { appId: string; appSecret: string };
assert.equal(config.appId, 'cli_aa361b62033adbe8');
const client = new Client({ appId: config.appId, appSecret: config.appSecret });
const adapter = new FeishuAdapter(channel);
let listCalls = 0;
const list = client.im.message.list.bind(client.im.message);
(adapter as any).restClient = { im: { message: {
  get: client.im.message.get.bind(client.im.message),
  list: async (...args: Parameters<typeof list>) => { listCalls++; return list(...args); },
} } };
const exec = promisify(execFile);
const env = { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' };
async function user(args: string[]): Promise<any> {
  const { stdout } = await exec('lark-cli', ['--profile', 'dev-debug', ...args, '--as', 'user', '--json'], { env, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  const envelope = JSON.parse(stdout);
  assert.equal(envelope.ok, true);
  assert.equal(envelope.identity, 'user');
  return envelope.data;
}
async function messages(chat: string): Promise<any[]> {
  const data = await user(['im', '+chat-messages-list', '--chat-id', chat, '--order', 'asc', '--page-size', '50', '--page-all', '--no-reactions']);
  assert.equal(data.has_more, false);
  return data.messages.filter((m: any) => m.msg_type !== 'system' && !m.deleted);
}
const native = (s: BridgeSession) => {
  const id = getSessionCodexThreadId(s); assert.ok(id);
  const indexed = getCodexSessionByThreadId(id); assert.ok(indexed);
  return fs.readFileSync(indexed.filePath, 'utf8');
};
const checkpoints = (chat: string): CardForkCheckpoint[] => fs.readdirSync(`${home}/data/card-fork-checkpoints`)
  .filter(f => f.endsWith('.json')).map(f => read<CardForkCheckpoint>(`${home}/data/card-fork-checkpoints/${f}`)).filter(c => c.chatId === chat);
async function until<T>(probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const result = await probe(); if (result !== undefined) return result;
    await delay(1500);
  }
  throw new Error('Timed out; inspect the same evidence and sessions before retrying');
}
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const stateFile = path.join(output, 'state.json');
const state = fs.existsSync(stateFile) ? read<any>(stateFile) : { sourceId, runId: crypto.randomUUID(), results: {}, pending: [] };
assert.equal(state.sourceId, sourceId);
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
save();
async function once<T>(key: string, action: () => Promise<T>, retryable = false): Promise<T> {
  if (key in state.results) return state.results[key];
  assert.ok(retryable || !state.pending.includes(key), `Reconcile pending action: ${key}`);
  state.pending = [...new Set([...state.pending, key])]; save();
  const result = await action(); state.results[key] = result;
  state.pending = state.pending.filter((k: string) => k !== key); save();
  console.log(JSON.stringify({ stage: key, status: 'passed' })); return result;
}
async function input(key: string, targetId: string, text: string): Promise<void> {
  await once(key, async () => {
    const { stdout } = await exec('codelark', ['sessions', '--home', home, '--json'], { env });
    const targets = JSON.parse(stdout).filter((s: any) => s.target === targetId);
    assert.equal(targets.length, 1);
    const target = targets[0].target;
    const result = await exec('codelark', ['send', 'agent', '--source', target, '--source-home', home,
      '--target', target, '--home', home, '--text', text, '--idempotency-key', `${state.runId}-${key}`], { env, timeout: 60_000 });
    const delivered = JSON.parse(result.stdout); assert.equal(delivered.ok, true); assert.equal(delivered.target, target);
    return delivered;
  }, true);
}
async function filler(key: string): Promise<void> {
  await once(key, async () => {
    const result = await client.im.message.create({ params: { receive_id_type: 'chat_id' }, data: {
      receive_id: sourceBinding!.chatId, msg_type: 'text', content: JSON.stringify({ text: `fork-window ${state.runId} ${key}` }),
      uuid: crypto.createHash('sha256').update(`${state.runId}-${key}`).digest('hex').slice(0, 32),
    } });
    assert.equal(result.code, 0); assert.ok(result.data?.message_id); return result.data.message_id;
  }, true);
}
// Check user read access before creating any new messages or group.
await once('read-preflight', () => messages(sourceBinding.chatId), true);
for (let i = 0; i < 15; i++) await filler(`before-${i}`);
const answer = `ACK_WINDOW_${state.runId}`;
await input('source-boundary', sourceId, `不要使用工具；保留此前记忆，只回复 ${answer}`);
const boundary = await once('completed-boundary', () => until(() => {
  if (!native(session(sourceId)).includes(answer)) return undefined;
  return checkpoints(sourceBinding.chatId).filter(c => c.status === 'completed')
    .sort((a, b) => (b.sealedAt || 0) - (a.sealedAt || 0))
    .find(c => fs.readFileSync(getCodexSessionByThreadId(c.threadId)!.filePath, 'utf8').split('\n')
        .some(line => line.includes(answer) && crypto.createHash('sha1').update(line.trim()).digest('hex') === c.signature));
}), true);
await filler('after-boundary-0');
await filler('after-boundary-1');
await once('bounded-real-api', async () => {
  const all = await messages(sourceBinding.chatId);
  const end = all.findIndex(m => m.message_id === boundary.messageId); assert.ok(end > 10);
  const expected = all.slice(0, end + 1).slice(-11);
  listCalls = 0;
  const actual = await adapter.listChatMessageIdsThrough(sourceBinding.chatId, boundary.messageId, 10);
  assert.deepEqual(actual, expected.map(m => m.message_id)); assert.equal(listCalls, 1);
  const firstCard = all.find(m => m.msg_type === 'interactive' && m.content.includes('ACK_ALPHA')); assert.ok(firstCard);
  const early = await adapter.listChatMessageIdsThrough(sourceBinding.chatId, firstCard.message_id, 10);
  assert.deepEqual(early, all.slice(0, all.indexOf(firstCard) + 1).slice(-11).map(m => m.message_id));
  return { expected, actual, boundedPageCount: 1, sourceHistory: native(session(sourceId)), early };
}, true);
const branchName = `dev-debug-window-${state.runId.slice(0, 8)}`;
await input('fork-default', sourceId, `/fork ${branchName}`);
const branch = await once('branch-binding', () => until(() => {
  const fork = sessions().find(s => s.name?.endsWith(branchName));
  return fork && bindings().find(b => b.bridgeSessionId === fork.id);
}), true);
await once('forwarded-history', async () => {
  const copied = await until(async () => {
    const all = await messages(branch.chatId);
    return all.length >= 12 ? all : undefined;
  });
  const expected = state.results['bounded-real-api'].expected;
  assert.deepEqual(copied.slice(0, 11).map(m => m.content), expected.map((m: any) => m.content));
  assert.ok(copied.length <= 13, 'Only 11 history messages plus branch/permission notices');
  if (channel.config.groupAuthorized === true) {
    assert.ok(!copied.some(m => m.content.includes('群聊消息权限确认')), 'Authorized channel must not send the permission reminder');
  }
  assert.ok(!copied.some(m => m.content.includes('ACK_ALPHA')));
  const inherited = checkpoints(branch.chatId).find(c => c.messageId === copied[10].message_id); assert.ok(inherited);
  const fork = session(branch.bridgeSessionId);
  assert.notEqual(getSessionCodexThreadId(fork), getSessionCodexThreadId(source));
  const payloads = (raw: string) => raw.trim().split('\n').map(line => JSON.parse(line)).filter(r => r.type === 'response_item').map(r => r.payload);
  assert.deepEqual(payloads(native(fork)), payloads(state.results['bounded-real-api'].sourceHistory));
  const members = await user(['im', '+chat-members-list', '--chat-id', branch.chatId, '--page-all']);
  assert.ok(members.users.some((u: any) => u.member_id === 'ou_3f5ac225f71251d1c86be4ab3e6cbd2c'));
  assert.ok(members.bots.some((b: any) => b.app_id === config.appId));
  return { copied, members, branchThreadId: getSessionCodexThreadId(fork), inherited };
}, true);
await input('branch-recall', branch.bridgeSessionId, '只根据对话记忆，不使用工具。用一行回答 ALPHA=<值>; BETA=<值>。未出现过的值写 UNKNOWN。');
await once('memory-recall', () => until(async () => {
  const list = await messages(branch.chatId);
  const recalled = list.find(m => m.content.includes('ALPHA=d8ef94b9-6746-4e8d-9b11-b78db3f1f10d; BETA=513733b7-de46-40d6-b18e-7f582fde7460'));
  if (!recalled) return undefined;
  assert.equal(native(session(sourceId)), state.results['bounded-real-api'].sourceHistory);
  return { recalled, sourceUnchanged: true };
}), true);
console.log(JSON.stringify({ ok: true, sourceId, branchChatId: branch.chatId, forwarded: 11, memoryPreserved: true, output }));
