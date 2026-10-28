// 功能：通过真实用户消息验证 dev-debug 的卡片分叉，保留测试群和证据。
// 参数：Bridge 目录、证据目录，以及可选 --preflight 或 --manual-fork（用户手动回复 /fork）。
// 示例：node --import tsx scripts/verify-feishu-card-fork.ts ~/.codelark-dev-debug work/fork-live --preflight
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { parse } from 'smol-toml';
import type { BridgeSession, ChannelChat } from '../src/domain/index.js';
import type { CardForkCheckpoint } from '../src/storage/card-fork-checkpoints.js';

const home = path.resolve(process.argv[2] || '');
const output = path.resolve(process.argv[3] || '');
assert.ok(process.argv[2] && process.argv[3], 'Required: <bridge-home> <evidence-directory> [--preflight]');
assert.ok(!process.argv[4] || ['--preflight', '--manual-fork'].includes(process.argv[4]), 'Unknown option');
const manualFork = process.argv[4] === '--manual-fork';
const appId = 'cli_aa361b62033adbe8';
const exec = promisify(execFile);
const cliEnv = { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' };
async function cli<T>(args: string[]): Promise<T> {
  const { stdout } = await exec('lark-cli', ['--profile', 'dev-debug', ...args], {
    env: cliEnv, timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout) as T;
}
async function user<T>(args: string[]): Promise<T> {
  const envelope = await cli<{ ok: boolean; identity: string; data: T }>([...args, '--as', 'user', '--json']);
  assert.equal(envelope.ok, true, JSON.stringify(envelope));
  assert.equal(envelope.identity, 'user');
  return envelope.data;
}
function read<T>(file: string): T { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
function optionalRecords<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return Object.values(read<Record<string, T>>(file));
}
async function until<T>(label: string, probe: () => T | undefined | Promise<T | undefined>, seconds = 180): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  let nextLog = 0;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= nextLog) { console.log(`Waiting: ${label}`); nextLog = Date.now() + 15_000; }
    await delay(1500);
  }
  throw new Error(`Timed out: ${label}; retain this evidence directory and inspect the same sessions before retrying`);
}

const config = parse(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
const channels = config.channels as Array<{ config: { app_id: string } }>;
assert.ok(channels.some(c => c.config.app_id === appId), 'Bridge must use the dev-debug app');
const pid = Number(fs.readFileSync(path.join(home, 'runtime/bridge.pid'), 'utf8'));
process.kill(pid, 0);
const environment = Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map(entry => {
  const at = entry.indexOf('='); return [entry.slice(0, at), entry.slice(at + 1)];
}));
assert.equal(fs.realpathSync(environment.CODELARK_HOME!), fs.realpathSync(home));
assert.ok(environment.CODEX_HOME, 'Live Bridge must have an isolated CODEX_HOME');
process.env.CODELARK_HOME = home;
process.env.CODEX_HOME = environment.CODEX_HOME;
const auth = await cli<{ appId: string; verified: boolean; identities: { user: { available: boolean; openId?: string; scope?: string } } }>(['auth', 'status', '--json', '--verify']);
assert.equal(auth.appId, appId, 'User authorization must belong to the same enterprise app as dev-debug');
assert.equal(auth.verified, true);
assert.equal(auth.identities.user.available, true, 'dev-debug user authorization is missing; complete its device flow before running real /fork');
assert.ok(auth.identities.user.openId);
const scopes = new Set(auth.identities.user.scope?.split(/\s+/));
for (const scope of ['im:chat:read', 'im:chat.members:read', 'im:message.group_msg:get_as_user', ...(!manualFork ? ['im:chat:create_by_user', 'im:message.send_as_user'] : [])]) {
  assert.ok(scopes.has(scope), `Missing user scope: ${scope}; do not create or send until authorization is complete`);
}
console.log(JSON.stringify({ preflight: 'passed', appId, pid, home, userOpenId: auth.identities.user.openId }));
if (process.argv[4] === '--preflight') process.exit(0);

const { getCodexSessionByThreadId } = await import('../src/runtime/codex/session-index.js');
const { getSessionCodexThreadId, getSessionWorkingDirectory } = await import('../src/domain/session-runtime.js');
const { createConfigService } = await import('../src/configuration/service.js');
const { projectSessionConfiguration } = await import('../src/bridge/session/command-use-cases/inherit-session-configuration.js');
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
const stateFile = path.join(output, 'state.json');
interface State { appId: string; home: string; runId: string; alpha: string; beta: string; branchOnly: string; pending: string[]; results: Record<string, unknown> }
const state: State = fs.existsSync(stateFile) ? read<State>(stateFile) : {
  appId, home, runId: crypto.randomUUID().slice(0, 8), alpha: crypto.randomUUID(), beta: crypto.randomUUID(),
  branchOnly: crypto.randomUUID(), pending: [], results: {},
};
assert.equal(state.appId, appId);
assert.equal(state.home, home);
function save(): void {
  fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(`${stateFile}.tmp`, stateFile);
}
save();
async function once<T>(key: string, action: () => Promise<T>, idempotent = false): Promise<T> {
  if (key in state.results) return state.results[key] as T;
  assert.ok(idempotent || !state.pending.includes(key), `${key} has an unknown outcome; inspect and reconcile the existing operation instead of duplicating it`);
  state.pending = [...new Set([...state.pending, key])]; save();
  const result = await action();
  state.results[key] = result; state.pending = state.pending.filter(k => k !== key); save();
  console.log(JSON.stringify({ stage: key, status: 'passed' }));
  return result;
}
interface Message { message_id: string; msg_type: string; content: unknown; sender?: { id?: string; sender_type?: string } }
async function messages(chatId: string): Promise<Message[]> {
  const data = await user<{ messages: Message[]; has_more?: boolean }>(['im', '+chat-messages-list', '--chat-id', chatId, '--order', 'asc', '--page-size', '50', '--page-all', '--no-reactions']);
  assert.equal(data.has_more, false, 'Message evidence must not be truncated');
  assert.ok(Array.isArray(data.messages));
  return data.messages;
}
async function send(key: string, chatId: string, text: string, replyTo?: string): Promise<{ message_id: string }> {
  return once(key, () => user<{ message_id: string }>(['im', replyTo ? '+messages-reply' : '+messages-send',
    replyTo ? '--message-id' : '--chat-id', replyTo || chatId, '--text', text,
    '--idempotency-key', `${state.runId}-${key}`]), true);
}
async function input(key: string, binding: ChannelChat, text: string): Promise<unknown> {
  if (!manualFork) return send(key, binding.chatId, text);
  return once(key, async () => {
    const discovery = await exec('codelark', ['sessions', '--home', home, '--json'], { env: cliEnv });
    const found = JSON.parse(discovery.stdout) as Array<{ target: string; chat_id?: string; chat_name?: string; session_id?: string }>;
    const candidates = found.filter(s => Object.values(s).includes(binding.bridgeSessionId) || Object.values(s).includes(binding.chatId));
    assert.equal(candidates.length, 1, 'Resolve the test session uniquely through the public CLI');
    const target = candidates[0]!.target; assert.ok(target);
    const result = await exec('codelark', ['send', 'agent', '--source', target, '--source-home', home, '--target', target,
      '--home', home, '--text', text, '--idempotency-key', `${state.runId}-${key}`], { env: cliEnv, timeout: 60_000 });
    const delivered = JSON.parse(result.stdout) as { ok: boolean; target: string; chat_name: string };
    assert.equal(delivered.ok, true); assert.equal(delivered.target, target);
    assert.equal(delivered.chat_name, candidates[0]!.chat_name);
    return delivered;
  }, true);
}
function sessions(): BridgeSession[] { return optionalRecords(path.join(home, 'data/sessions.json')); }
function session(id: string): BridgeSession { const s = sessions().find(s => s.id === id); assert.ok(s); return s; }
function bindingNamed(name: string): ChannelChat | undefined {
  const candidates = sessions().filter(s => s.name === name || s.name?.endsWith(`]${name}`) || s.name?.endsWith(`] ${name}`));
  assert.ok(candidates.length <= 1, `Ambiguous session: ${name}`);
  return optionalRecords<ChannelChat>(path.join(home, 'data/channel-chats.json')).find(b => b.bridgeSessionId === candidates[0]?.id && b.channelType === 'feishu-default');
}
function checkpoints(chatId: string): CardForkCheckpoint[] {
  const dir = path.join(home, 'data/card-fork-checkpoints');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => read<CardForkCheckpoint>(path.join(dir, f))).filter(c => c.chatId === chatId);
}
function history(s: BridgeSession): string {
  const id = getSessionCodexThreadId(s); assert.ok(id);
  const source = getCodexSessionByThreadId(id); assert.ok(source, `Missing native history: ${id}`);
  return fs.readFileSync(source.filePath, 'utf8');
}
function prefixAt(checkpoint: CardForkCheckpoint): string {
  const source = getCodexSessionByThreadId(checkpoint.threadId); assert.ok(source);
  const rows = fs.readFileSync(source.filePath, 'utf8').trimEnd().split('\n');
  const end = rows.findIndex(row => crypto.createHash('sha1').update(row.trim()).digest('hex') === checkpoint.signature);
  assert.ok(end >= 0, 'Card checkpoint must reference a real native record');
  return rows.slice(0, end + 1).join('\n');
}
function lastAnswer(raw: string): string | undefined {
  for (const row of raw.trimEnd().split('\n').reverse()) {
    const r = JSON.parse(row);
    if (r.type === 'event_msg' && r.payload?.type === 'task_complete' && r.payload.last_agent_message) return r.payload.last_agent_message;
    if (r.type === 'response_item' && r.payload?.role === 'assistant' && r.payload.channel !== 'commentary') {
      return r.payload.content.filter((part: { type: string }) => part.type === 'output_text').map((part: { text: string }) => part.text).join('');
    }
  }
  return undefined;
}
async function completedCard(key: string, binding: ChannelChat, expected: string, previous: string[]): Promise<CardForkCheckpoint> {
  return once(key, () => until(key, () => {
    const active = session(binding.bridgeSessionId);
    const threadId = getSessionCodexThreadId(active);
    if (!threadId || !getCodexSessionByThreadId(threadId)) return undefined;
    if (lastAnswer(history(active))?.trim() !== expected) return undefined;
    return checkpoints(binding.chatId).find(c => !previous.includes(c.messageId) && lastAnswer(prefixAt(c))?.trim() === expected);
  }), true);
}

const stem = `dev-debug-fork-${state.runId}`;
const workspace = path.join(output, 'workspace');
fs.mkdirSync(workspace, { recursive: true });
if (manualFork) {
  await once('bootstrap-source', async () => {
    const resultFile = path.join(output, 'source-bootstrap.json');
    const result = await exec(process.execPath, ['--import', 'tsx', 'scripts/real-feishu-product-new-session.ts',
      '--channel-type', 'feishu-default', '--channel-alias', 'dev-debug', '--user-open-id', auth.identities.user.openId!,
      '--group-name', `${stem}-source`, '--workdir', workspace, '--run-id', state.runId, '--output', resultFile],
    { env: { ...cliEnv, CODELARK_HOME: home, CODEX_HOME: environment.CODEX_HOME }, timeout: 60_000 });
    fs.writeFileSync(path.join(output, 'source-bootstrap.log'), result.stdout + result.stderr);
    return read(resultFile);
  });
} else {
  const lobby = await once('create-lobby', () => user<{ chat_id: string }>(['im', '+chat-create', '--name', `${stem}-entry`, '--bots', appId]));
  assert.ok(lobby.chat_id.startsWith('oc_'));
  await send('new-source', lobby.chat_id, `/new ${stem}-source ${JSON.stringify(workspace)}`);
}
const source = await once('source-binding', () => until('source binding from real /new', () => bindingNamed(`${stem}-source`)), true);
await input('remember-alpha', source, `这是会话分叉测试，不要使用工具或访问文件。只在对话中记住 ALPHA=${state.alpha}。只回复 ACK_ALPHA。`);
const cardA = await completedCard('card-alpha', source, 'ACK_ALPHA', []);
await once('card-alpha-readback', async () => {
  const list = await messages(source.chatId); assert.ok(list.some(m => m.message_id === cardA.messageId && m.msg_type === 'interactive')); return list;
}, true);
await input('remember-beta', source, `仍然不要使用工具。记住 BETA=${state.beta}，保留 ALPHA。只回复 ACK_BETA。`);
const cardB = await completedCard('card-beta', source, 'ACK_BETA', [cardA.messageId]);
assert.notEqual(cardA.messageId, cardB.messageId, 'Each user input must produce a separate card');
assert.ok(prefixAt(cardA).includes(state.alpha));
assert.ok(!prefixAt(cardA).includes(state.beta), 'Card A checkpoint must exclude the later user message');
await once('source-before-fork', async () => ({ session: session(source.bridgeSessionId), history: history(session(source.bridgeSessionId)) }), true);
if (manualFork) {
  if (!bindingNamed(`${stem}-branch`)) {
    console.log(JSON.stringify({ readyForUserFork: true, sourceChatId: source.chatId, replyToCard: cardA.messageId,
      cardAnswer: 'ACK_ALPHA', command: `/fork ${stem}-branch`, output }));
    process.exit(0);
  }
} else await send('fork-alpha', source.chatId, `/fork ${stem}-branch`, cardA.messageId);
const branch = await once('branch-binding', () => until('branch binding from real reply /fork', () => bindingNamed(`${stem}-branch`)), true);
assert.notEqual(branch.chatId, source.chatId);
assert.notEqual(branch.bridgeSessionId, source.bridgeSessionId);
const actualFork = await once('actual-user-fork-command', async () => {
  const commands = (await messages(source.chatId)).filter(m => m.sender?.id === auth.identities.user.openId
    && typeof m.content === 'string' && m.content.includes(`/fork ${stem}-branch`));
  assert.ok(commands.length > 0, 'A real user /fork message is required; a synthetic command does not satisfy this test');
  for (const command of commands.reverse()) {
    const raw = await user<{ items: Array<{ message_id: string; parent_id?: string; sender: { id: string } }> }>([
      'api', 'GET', `/open-apis/im/v1/messages/${command.message_id}`,
    ]);
    const reply = raw.items.find(m => m.message_id === command.message_id);
    const checkpoint = [cardA, cardB].find(c => c.messageId === reply?.parent_id);
    if (checkpoint && reply?.sender.id === auth.identities.user.openId) return { raw, checkpoint };
  }
  throw new Error('The user /fork command did not reply to a prepared card');
}, true);
const includesBeta = actualFork.checkpoint.messageId === cardB.messageId;
await once('fork-history-invariants', async () => {
  const src = session(source.bridgeSessionId), fork = session(branch.bridgeSessionId);
  assert.notEqual(getSessionCodexThreadId(fork), getSessionCodexThreadId(src));
  assert.equal(getSessionWorkingDirectory(fork), getSessionWorkingDirectory(src));
  const service = createConfigService({ migrate: false });
  const projected = (s: BridgeSession) => projectSessionConfiguration(service.snapshot({ kind: 'session', sessionId: s.id, cwd: workspace }).config, workspace, 'codex');
  assert.deepEqual(projected(fork), projected(src));
  const raw = history(fork);
  assert.ok(raw.includes(state.alpha) && raw.includes('ACK_ALPHA'));
  assert.equal(raw.includes(state.beta), includesBeta);
  assert.equal(raw.includes('ACK_BETA'), includesBeta);
  assert.equal(history(src), (state.results['source-before-fork'] as { history: string }).history);
  const memberData = await user<{ users: Array<{ member_id: string }>; bots: Array<{ app_id: string }> }>(['im', '+chat-members-list', '--chat-id', branch.chatId, '--page-all']);
  assert.ok(memberData.users.some(u => u.member_id === auth.identities.user.openId), 'Fork must invite the operator');
  assert.ok(memberData.bots.some(b => b.app_id === appId), 'Fork must include dev-debug');
  const branchMessages = await messages(branch.chatId);
  const inheritedIds = new Set(checkpoints(branch.chatId).map(c => c.messageId));
  const cards = branchMessages.filter(m => m.msg_type === 'interactive' && inheritedIds.has(m.message_id));
  assert.equal(cards.length, includesBeta ? 2 : 1);
  assert.ok(JSON.stringify(cards).includes(state.alpha), 'Fork must forward the inherited A card into Feishu');
  assert.equal(JSON.stringify(cards).includes(state.beta), includesBeta, 'Forwarded history must stop at the selected card');
  assert.ok(String(cards[0]?.content).includes('ACK_ALPHA'), 'Inherited cards must retain chronological order');
  if (includesBeta) assert.ok(String(cards[1]?.content).includes('ACK_BETA'));
  return { source: src, branch: fork, history: raw, members: memberData, messages: branchMessages };
}, true);
await input('branch-recall', branch, '只根据对话记忆，不使用工具。用一行回答 ALPHA=<值>; BETA=<值>。未出现过的值写 UNKNOWN。');
await completedCard('branch-recall-card', branch, `ALPHA=${state.alpha}; BETA=${includesBeta ? state.beta : 'UNKNOWN'}`, []);
await input('branch-private', branch, `记住只在这个分支出现的 GAMMA=${state.branchOnly}，不要访问文件。只回复 ACK_GAMMA。`);
await completedCard('branch-private-card', branch, 'ACK_GAMMA', [(state.results['branch-recall-card'] as CardForkCheckpoint).messageId]);
await input('source-recall', source, '只根据对话记忆，不使用工具。用一行回答 ALPHA=<值>; BETA=<值>; GAMMA=<值>。未出现过的值写 UNKNOWN。');
await completedCard('source-recall-card', source, `ALPHA=${state.alpha}; BETA=${state.beta}; GAMMA=UNKNOWN`, [cardA.messageId, cardB.messageId]);
assert.ok(!history(session(source.bridgeSessionId)).includes(state.branchOnly), 'Branch messages must not leak into the original thread');
await once('final-user-readbacks', async () => ({ source: await messages(source.chatId), branch: await messages(branch.chatId) }), true);
await input('fork-latest-completed', source, `/fork ${stem}-latest`);
const latestBranch = await once('latest-branch-binding', () => until('standalone /fork branch', () => bindingNamed(`${stem}-latest`)), true);
await once('latest-default-invariants', async () => {
  const latestCard = state.results['source-recall-card'] as CardForkCheckpoint;
  const srcMessages = await messages(source.chatId);
  const end = srcMessages.findIndex(m => m.message_id === latestCard.messageId);
  assert.ok(end >= 0);
  const expected = srcMessages.slice(0, end + 1).filter(m => m.msg_type !== 'system').slice(-11);
  const copies = await until('all forwarded messages', async () => {
    const items = (await messages(latestBranch.chatId)).filter(m => m.msg_type !== 'system');
    return items.length >= expected.length ? items : undefined;
  });
  assert.deepEqual(copies.slice(0, expected.length).map(m => m.content), expected.map(m => m.content));
  const fork = session(latestBranch.bridgeSessionId);
  assert.notEqual(getSessionCodexThreadId(fork), getSessionCodexThreadId(session(source.bridgeSessionId)));
  const inherited = checkpoints(latestBranch.chatId).find(c => c.messageId === copies[expected.length - 1]!.message_id);
  assert.ok(inherited && inherited.threadId === getSessionCodexThreadId(fork));
  assert.equal(lastAnswer(prefixAt(inherited)), `ALPHA=${state.alpha}; BETA=${state.beta}; GAMMA=UNKNOWN`);
  assert.ok(!history(fork).includes(state.branchOnly));
  return { sourceBoundary: latestCard, branch: latestBranch, forwarded: expected.length, messages: copies };
}, true);
console.log(JSON.stringify({ ok: true, appId, output, sourceChatId: source.chatId, branchChatId: branch.chatId,
  latestChatId: latestBranch.chatId, cardA: cardA.messageId, cardB: cardB.messageId }));
