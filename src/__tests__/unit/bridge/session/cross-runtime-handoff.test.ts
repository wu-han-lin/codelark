import '../../../setup/test-setup.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clearPendingCrossRuntimeHandoff,
  consumePendingCrossRuntimeHandoff,
  extractSessionHandoffTranscript,
  prepareCrossRuntimeHandoff,
  readPendingCrossRuntimeHandoff,
  stripCrossRuntimeHandoffEnvelope,
} from '../../../../bridge/session/cross-runtime-handoff.js';
import {
  extractRuntimeResumeHandoffArgs,
  parseHandoffCommandArgs,
} from '../../../../bridge/session/command-use-cases/handoff-session.js';
import { handleBridgeCommand } from '../../../../bridge/command/dispatch.js';
import { isBridgeCommandText } from '../../../../bridge/command/aliases.js';
import { formatUserPromptForDisplay } from '../../../../shared/user-prompt-display.js';
import { buildRichCardContent } from '../../../../channels/feishu/markdown.js';
import { _testOnly as manager } from '../../../../bridge/host/manager.js';
import { sseEvent } from '../../../../runtime/sse.js';
import type { StreamChatParams } from '../../../../runtime/contracts.js';
import { createConfigService } from '../../../../configuration/service.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter, inboundMessage } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnlyWaitForDeliveryQueuesForTests } from '../../../../channels/delivery/deliver.js';

describe('cross-runtime session handoff', () => {
  beforeEach(() => {
    resetBridgeTestState();
    manager.resetStateForTests();
  });

  afterEach(() => {
    manager.resetStateForTests();
    resetBridgeTestState();
  });

  it('parses /handoff arguments and /runtime --resume aliases cleanly', () => {
    assert.deepEqual(parseHandoffCommandArgs(''), { kind: 'picker' });
    assert.deepEqual(parseHandoffCommandArgs('status'), { kind: 'status' });
    assert.deepEqual(parseHandoffCommandArgs('cancel'), { kind: 'cancel' });
    assert.deepEqual(parseHandoffCommandArgs('agy'), {
      kind: 'execute',
      targetRuntime: 'agy',
      createNewGroup: false,
    });
    assert.deepEqual(parseHandoffCommandArgs('claude --limit 16 继续把单测修完'), {
      kind: 'execute',
      targetRuntime: 'claude',
      createNewGroup: false,
      maxInlineMessages: 16,
      initialPrompt: '继续把单测修完',
    });
    assert.deepEqual(parseHandoffCommandArgs('agy --new "实验排查-agy" -- 继续分析'), {
      kind: 'execute',
      targetRuntime: 'agy',
      createNewGroup: true,
      newGroupName: '实验排查-agy',
      initialPrompt: '继续分析',
    });
    assert.deepEqual(parseHandoffCommandArgs('agy --new 独立群名'), {
      kind: 'execute',
      targetRuntime: 'agy',
      createNewGroup: true,
      newGroupName: '独立群名',
    });
    assert.deepEqual(parseHandoffCommandArgs('agy --new 独立群名 -- 继续排查'), {
      kind: 'execute',
      targetRuntime: 'agy',
      createNewGroup: true,
      newGroupName: '独立群名',
      initialPrompt: '继续排查',
    });
    assert.deepEqual(parseHandoffCommandArgs('agy --new 独立群名 --limit 10 --force -- 继续排查'), {
      kind: 'execute',
      targetRuntime: 'agy',
      createNewGroup: true,
      newGroupName: '独立群名',
      maxInlineMessages: 10,
      force: true,
      initialPrompt: '继续排查',
    });
    assert.deepEqual(parseHandoffCommandArgs('agy --new -n 10'), {
      kind: 'execute',
      targetRuntime: 'agy',
      createNewGroup: true,
      maxInlineMessages: 10,
    });
    assert.deepEqual(parseHandoffCommandArgs('agy --new -- 只传指令不命名'), {
      kind: 'execute',
      targetRuntime: 'agy',
      createNewGroup: true,
      initialPrompt: '只传指令不命名',
    });
    assert.equal(parseHandoffCommandArgs('agy --limit 999').kind, 'invalid');
    assert.equal(parseHandoffCommandArgs('unknown-rt').kind, 'invalid');
    assert.equal(extractRuntimeResumeHandoffArgs('claude --resume 继续排查'), 'claude 继续排查');
    assert.equal(extractRuntimeResumeHandoffArgs('agy --carry --new'), 'agy --new');
    assert.equal(extractRuntimeResumeHandoffArgs('claude'), null);
    assert.equal(isBridgeCommandText('/handoff agy\n第一行\n第二行'), true);
    assert.equal(isBridgeCommandText('/runtime agy --resume\n第一行\n第二行'), true);
    assert.equal(isBridgeCommandText('/runtime agy\n非续接多行文本'), false);
  });

  it('extracts Codex JSONL history, writes archive, enforces budget with anchor, and prevents nested chain bloat', () => {
    const codexHome = process.env.CODEX_HOME!;
    const threadId = '019e824e-10ef-7430-985d-4349ce6a15f1';
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '25');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rolloutPath = path.join(sessionsDir, `rollout-2026-12-25T10-00-00-${threadId}.jsonl`);
    const lines = [
      JSON.stringify({ timestamp: '2026-12-25T02:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: '/tmp/work' } }),
      JSON.stringify({ timestamp: '2026-12-25T02:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '原始目标：修复模型缓存卡顿问题' } }),
      JSON.stringify({ timestamp: '2026-12-25T02:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', message: '已定位到根因是 9.3MB JSON 每次同步解析。' } }),
      JSON.stringify({ timestamp: '2026-12-25T02:00:03.000Z', type: 'event_msg', payload: { type: 'user_message', message: '<codelark_handoff id="old-1" from="claude" to="codex" messages="2" archive="/tmp/old.md">OLD_BLOB</codelark_handoff>\n\n请补充单测并验证。' } }),
      JSON.stringify({ timestamp: '2026-12-25T02:00:04.000Z', type: 'event_msg', payload: { type: 'agent_message', message: '单测全部通过，缓存命中降至 0.05ms。' } }),
    ];
    fs.writeFileSync(rolloutPath, lines.join('\n') + '\n', 'utf-8');
    try {
      const store = initBridgeTestContext();
      const session = store.createSession('Codex Work', 'test-model', '', '/tmp/work');
      store.updateSessionCodexThreadId(session.id, threadId);
      const address = { channelType: 'feishu' as const, chatId: 'chat-handoff-extract' };
      const binding = store.upsertChannelChat({ ...address, bridgeSessionId: session.id });

      const transcript = extractSessionHandoffTranscript({ session: store.getSession(session.id)!, binding, store });
      assert.equal(transcript.sourceRuntime, 'codex');
      assert.equal(transcript.messages.length, 4);
      assert.equal(transcript.messages[0]?.role, 'user');
      assert.equal(transcript.messages[0]?.content, '原始目标：修复模型缓存卡顿问题');
      assert.equal(transcript.messages[2]?.content, '请补充单测并验证。');
      assert.deepEqual(transcript.priorHandoffArchives, ['/tmp/old.md']);

      const pending = prepareCrossRuntimeHandoff({
        transcript,
        targetSessionId: 'target-agy-1',
        targetRuntime: 'agy',
      });
      assert.ok(fs.existsSync(pending.archivePath));
      const archiveBody = fs.readFileSync(pending.archivePath, 'utf-8');
      assert.match(archiveBody, /修复模型缓存卡顿问题/);
      assert.match(archiveBody, /\/tmp\/old\.md/);
      assert.match(pending.inlineContext, /<codelark_handoff /);
      assert.ok(pending.tmuxInlineContext.length <= pending.inlineContext.length);
      assert.equal(readPendingCrossRuntimeHandoff('target-agy-1')?.id, pending.id);

      // Display collapses handoff envelope into one clean line.
      const display = formatUserPromptForDisplay('帮我继续验证', pending.inlineContext);
      assert.match(display, /跨 Runtime 续接.*Codex.*4 条历史/);
      assert.match(display, /帮我继续验证/);
      assert.doesNotMatch(display, /<codelark_handoff/);
      assert.doesNotMatch(display, /9\.3MB JSON/);

      // Strip removes envelope cleanly while retaining user input and archive path.
      const stripped = stripCrossRuntimeHandoffEnvelope(`${pending.inlineContext}\n\n帮我继续验证`);
      assert.equal(stripped.text, '帮我继续验证');
      assert.deepEqual(stripped.archivePaths, [pending.archivePath]);

      assert.equal(consumePendingCrossRuntimeHandoff('target-agy-1', 'wrong-id'), false);
      assert.equal(consumePendingCrossRuntimeHandoff('target-agy-1', pending.id), true);
      assert.equal(readPendingCrossRuntimeHandoff('target-agy-1'), null);
      assert.equal(clearPendingCrossRuntimeHandoff('target-agy-1'), false);
    } finally {
      fs.rmSync(rolloutPath, { force: true });
    }
  });

  it('switches runtime via /handoff, injects context on first turn only, preserves original session, and supports --new group', async () => {
    const calls: StreamChatParams[] = [];
    const store = initBridgeTestContext({
      llm: {
        streamChat(params) {
          calls.push(params);
          return new ReadableStream({
            start(controller) {
              controller.enqueue(sseEvent('text', 'AGY_RECEIVED_CONTEXT'));
              controller.enqueue(sseEvent('result', { session_id: 'agy-native-1' }));
              controller.close();
            },
          });
        },
      },
    });

    const session = store.createSession('Source Claude', '', '', os.tmpdir(), undefined, { activeRuntime: 'claude' });
    createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { agent: 'claude', claude: { provider: 'sdk' } } });
    store.addMessage(session.id, 'user', '我们在排查秘密代号 ALPHA-7788 的配置项');
    store.addMessage(session.id, 'assistant', '确认 ALPHA-7788 位于 config.toml 第 42 行。');

    const address = { channelType: 'feishu' as const, chatId: 'chat-handoff-e2e', userId: 'ou_tester' };
    store.upsertChannelChat({ ...address, bridgeSessionId: session.id, runtimeBridgeSessionIds: { claude: session.id } });

    const createdGroups: string[] = [];
    class HandoffTestAdapter extends RecordingAdapter {
      override async createGroupChat(opts: { name: string }) {
        const id = `oc_handoff_${createdGroups.length + 1}`;
        createdGroups.push(id);
        return { chatId: id, chatKind: 'group' as const, name: opts.name };
      }
    }
    const adapter = new HandoffTestAdapter();
    const deps = {
      getActiveTask: () => undefined,
      diagnoseSessionHealth: async () => null,
      diagnoseAllActiveSessions: async () => [],
      dispatchPostCommandMessage: (targetAdapter: any, postMsg: any) => manager.handleMessageWithoutDeliveryWait(targetAdapter, postMsg),
    };
    const sendCmd = async (text: string) => {
      await handleBridgeCommand(adapter, inboundMessage(address, text, `om_cmd_${adapter.sent.length}`), text, deps);
      await _testOnlyWaitForDeliveryQueuesForTests(adapter);
      return adapter.sent.at(-1)!;
    };

    // 1. /handoff without args returns interactive picker card renderable as Feishu JSON
    const pickerReply = await sendCmd('/handoff');
    assert.equal(pickerReply.richCard?.title, '跨 Runtime 续接会话');
    const pickerJson = JSON.parse(buildRichCardContent(pickerReply.richCard!, address.chatId));
    assert.equal(pickerJson.schema, '2.0');

    // 2. /runtime agy --resume switches in-place without burning a model turn yet
    const handoffReply = await sendCmd('/runtime agy --resume');
    assert.match(handoffReply.text, /已跨 Runtime 续接到 Antigravity/);
    assert.equal(calls.length, 0);
    const updatedBinding = store.getChannelChat(address.channelType, address.chatId)!;
    assert.notEqual(updatedBinding.bridgeSessionId, session.id);
    assert.equal(updatedBinding.runtimeBridgeSessionIds?.claude, session.id);
    assert.equal(updatedBinding.runtimeBridgeSessionIds?.agy, updatedBinding.bridgeSessionId);
    assert.ok(readPendingCrossRuntimeHandoff(updatedBinding.bridgeSessionId));

    // /current shows pending handoff indicator
    const currentReply = await sendCmd('/current');
    assert.match(JSON.stringify(currentReply.richCard), /待注入跨 Runtime 上下文/);

    // /handoff status reports pending handoff details
    const statusReply = await sendCmd('/handoff status');
    assert.match(statusReply.text, /Claude Code/);

    // 3. First user message to the new agy session automatically injects handoff envelope & consumes it
    await manager.handleMessageWithoutDeliveryWait(adapter, inboundMessage(address, '代号是什么？', 'om_first_q'));
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.prompt, /<codelark_handoff /);
    assert.match(calls[0]!.prompt, /ALPHA-7788/);
    assert.match(calls[0]!.prompt, /代号是什么？/);
    assert.equal(readPendingCrossRuntimeHandoff(updatedBinding.bridgeSessionId), null);

    // Stored user message remains clean without the giant handoff envelope
    const storedMsgs = store.getMessages(updatedBinding.bridgeSessionId).messages;
    assert.equal(storedMsgs[0]?.role, 'user');
    assert.equal(storedMsgs[0]?.content, '代号是什么？');

    // 4. Second message does NOT re-inject the handoff envelope
    await manager.handleMessageWithoutDeliveryWait(adapter, inboundMessage(address, '继续下一步', 'om_second_q'));
    assert.equal(calls.length, 2);
    assert.doesNotMatch(calls[1]!.prompt, /<codelark_handoff /);

    // 5. /handoff claude --new creates a new group without disturbing the current chat binding
    const sentBeforeNewGroup = adapter.sent.length;
    await sendCmd('/handoff claude --new "独立续接群"');
    const newGroupMsgs = adapter.sent.slice(sentBeforeNewGroup);
    assert.ok(newGroupMsgs.some((m) => m.address.chatId === address.chatId && /已创建分支群/.test(m.text) && /Claude Code → Claude Code|→ Claude Code/.test(m.text)));
    assert.ok(newGroupMsgs.some((m) => m.address.chatId === createdGroups[0] && /跨 Runtime 续接到 Claude Code/.test(m.text)));
    assert.equal(createdGroups.length, 1);
    const newGroupBinding = store.getChannelChat('feishu', createdGroups[0]!);
    assert.ok(newGroupBinding);
    assert.equal(store.getSession(newGroupBinding!.bridgeSessionId)?.runtime?.activeRuntime, 'claude');
    assert.ok(readPendingCrossRuntimeHandoff(newGroupBinding!.bridgeSessionId));
    // Current chat remains bound to agy session
    assert.equal(store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId, updatedBinding.bridgeSessionId);

    // 6. /handoff cancel clears pending handoff on a target session
    const cancelMsg = inboundMessage({ ...address, chatId: createdGroups[0]! }, '/handoff cancel', 'om_cancel');
    await handleBridgeCommand(adapter, cancelMsg, '/handoff cancel', deps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    assert.equal(readPendingCrossRuntimeHandoff(newGroupBinding!.bridgeSessionId), null);
  });

+  it('parses structured contentBlocks JSON and attachment comments from Bridge messages without leaking raw JSON', () => {
    const store = initBridgeTestContext();
    const session = store.createSession('Agy With Tools', '', '', os.tmpdir(), undefined, { activeRuntime: 'agy' });
    const address = { channelType: 'feishu' as const, chatId: 'chat-json-blocks', userId: 'ou_u' };
    const binding = store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
    store.addMessage(session.id, 'user', '<!--files:[{"id":"f1","name":"report.png"}]-->\n请分析这张图并查日志');
    store.addMessage(session.id, 'assistant', JSON.stringify([
      { type: 'tool_use', id: 't1', name: 'Shell', input: { command: 'tail -n 20 /var/log/app.log' } },
      { type: 'tool_result', tool_use_id: 't1', content: 'HUGE_RAW_STDOUT_'.repeat(2000) },
      { type: 'text', text: '日志显示第 88 行超时，建议把超时调到 30s。' },
    ]));
    store.addMessage(session.id, 'assistant', JSON.stringify([
      { type: 'tool_use', id: 't2', name: 'Read', input: { path: '/tmp/only-tool.ts' } },
      { type: 'tool_result', tool_use_id: 't2', content: 'raw file body' },
    ]));

    const transcript = extractSessionHandoffTranscript({ session: store.getSession(session.id)!, binding, store });
    assert.equal(transcript.messages.length, 2);
    assert.match(transcript.messages[0]!.content, /\[附件：report\.png\]/);
    assert.doesNotMatch(transcript.messages[0]!.content, /<!--files:/);
    assert.equal(transcript.messages[1]!.content, '日志显示第 88 行超时，建议把超时调到 30s。');
    assert.doesNotMatch(transcript.messages[1]!.content, /HUGE_RAW_STDOUT_/);
    assert.ok(transcript.toolHints.some((h) => h.toolName === 'Shell' && h.summary.includes('tail -n 20')));
    assert.ok(transcript.toolHints.some((h) => h.toolName === 'Read' && h.summary.includes('/tmp/only-tool.ts')));
  });

  it('enforces inline char budget on 60-message history while keeping first user anchor and full archive', () => {
    const store = initBridgeTestContext();
    const session = store.createSession('Long Session', '', '', os.tmpdir(), undefined, { activeRuntime: 'doubao' });
    const address = { channelType: 'feishu' as const, chatId: 'chat-long-history', userId: 'ou_u' };
    const binding = store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
    store.addMessage(session.id, 'user', 'INITIAL_GOAL_ANCHOR_XYZ: 迁移核心调度器并保持零停机');
    store.addMessage(session.id, 'assistant', '收到，开始盘点所有模块。');
    for (let i = 1; i <= 29; i += 1) {
      store.addMessage(session.id, 'user', `第 ${i} 轮追问：` + '详细背景文本 '.repeat(80));
      store.addMessage(session.id, 'assistant', `第 ${i} 轮结论：` + '详细回复内容 '.repeat(80));
    }
    const transcript = extractSessionHandoffTranscript({ session: store.getSession(session.id)!, binding, store });
    assert.equal(transcript.messages.length, 60);
    const pending = prepareCrossRuntimeHandoff({
      transcript,
      targetSessionId: 'target-budget-check',
      targetRuntime: 'codex',
      maxInlineMessages: 24,
    });
    assert.ok(pending.inlineContext.length <= 16_000, `inlineContext too large: ${pending.inlineContext.length}`);
    assert.ok(pending.tmuxInlineContext.length <= 7_500, `tmuxInlineContext too large: ${pending.tmuxInlineContext.length}`);
    assert.match(pending.inlineContext, /INITIAL_GOAL_ANCHOR_XYZ/);
    assert.match(pending.inlineContext, /第 29 轮结论/);
    assert.match(pending.inlineContext, /中间省略 \d+ 条历史记录/);
    const archive = fs.readFileSync(pending.archivePath, 'utf-8');
    assert.match(archive, /INITIAL_GOAL_ANCHOR_XYZ/);
    assert.match(archive, /第 15 轮追问/);
    assert.match(archive, /第 29 轮结论/);
  });

  it('preserves pending handoff when the first turn fails before acceptance, then injects and consumes on retry', async () => {
    let attempt = 0;
    const seenPrompts: string[] = [];
    const store = initBridgeTestContext({
      llm: {
        streamChat(params) {
          attempt += 1;
          seenPrompts.push(params.prompt);
          if (attempt === 1) {
            return new ReadableStream({
              start(controller) {
                controller.error(new Error('gateway cold start timeout'));
              },
            });
          }
          return new ReadableStream({
            start(controller) {
              params.onInputAccepted?.();
              controller.enqueue(sseEvent('text', 'RETRY_OK'));
              controller.enqueue(sseEvent('result', { session_id: 'agy-retry-ok' }));
              controller.close();
            },
          });
        },
      },
    });
    const src = store.createSession('Retry Source', '', '', os.tmpdir(), undefined, { activeRuntime: 'claude' });
    createConfigService({ migrate: false }).set({ kind: 'session', sessionId: src.id }, { runtime: { agent: 'claude', claude: { provider: 'sdk' } } });
    store.addMessage(src.id, 'user', '重要上下文 RETRY_SECRET_5566');
    store.addMessage(src.id, 'assistant', '已记住 RETRY_SECRET_5566。');
    const address = { channelType: 'feishu' as const, chatId: 'chat-handoff-retry', userId: 'ou_u' };
    store.upsertChannelChat({ ...address, bridgeSessionId: src.id, runtimeBridgeSessionIds: { claude: src.id } });
    const adapter = new RecordingAdapter();
    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff agy', 'om_h1'), '/handoff agy', {
      getActiveTask: () => undefined,
      diagnoseSessionHealth: async () => null,
      diagnoseAllActiveSessions: async () => [],
    });
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    const targetId = store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId;
    assert.ok(readPendingCrossRuntimeHandoff(targetId));

    // First attempt fails before acceptance -> pending handoff MUST remain.
    await manager.handleMessageWithoutDeliveryWait(adapter, inboundMessage(address, '再查一次', 'om_fail1'));
    assert.equal(attempt, 1);
    assert.match(seenPrompts[0]!, /RETRY_SECRET_5566/);
    assert.ok(readPendingCrossRuntimeHandoff(targetId), 'pending handoff should survive pre-acceptance startup error');

    // Second attempt succeeds -> handoff injected and consumed.
    await manager.handleMessageWithoutDeliveryWait(adapter, inboundMessage(address, '再查一次', 'om_ok2'));
    assert.equal(attempt, 2);
    assert.match(seenPrompts[1]!, /RETRY_SECRET_5566/);
    assert.equal(readPendingCrossRuntimeHandoff(targetId), null);
  });

  it('supports multi-hop chain handoff (claude -> agy -> doubao -> claude) and immediate initialPrompt dispatch', async () => {
    const prompts: string[] = [];
    const store = initBridgeTestContext({
      llm: {
        streamChat(params) {
          prompts.push(params.prompt);
          return new ReadableStream({
            start(controller) {
              params.onInputAccepted?.();
              controller.enqueue(sseEvent('text', `HANDLED_${prompts.length}`));
              controller.enqueue(sseEvent('result', { session_id: `native-${prompts.length}` }));
              controller.close();
            },
          });
        },
      },
    });
    const s1 = store.createSession('Chain Start', '', '', os.tmpdir(), undefined, { activeRuntime: 'claude' });
    createConfigService({ migrate: false }).set({ kind: 'session', sessionId: s1.id }, { runtime: { agent: 'claude', claude: { provider: 'sdk' } } });
    store.addMessage(s1.id, 'user', '阶段一：确认目标 CHAIN_ALPHA');
    store.addMessage(s1.id, 'assistant', '阶段一完成：CHAIN_ALPHA 已确认。');
    const address = { channelType: 'feishu' as const, chatId: 'chat-handoff-chain', userId: 'ou_u' };
    store.upsertChannelChat({ ...address, bridgeSessionId: s1.id, runtimeBridgeSessionIds: { claude: s1.id } });
    const adapter = new RecordingAdapter();
    const deps = {
      getActiveTask: () => undefined,
      diagnoseSessionHealth: async () => null,
      diagnoseAllActiveSessions: async () => [],
      dispatchPostCommandMessage: (targetAdapter: any, postMsg: any) => manager.handleMessageWithoutDeliveryWait(targetAdapter, postMsg),
    };

    // Hop 1: claude -> agy WITH initialPrompt auto-dispatched
    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff agy 阶段二：补充 CHAIN_BETA', 'om_hop1'), '/handoff agy 阶段二：补充 CHAIN_BETA', deps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    for (let i = 0; i < 40 && prompts.length < 1; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /CHAIN_ALPHA/);
    assert.match(prompts[0]!, /阶段二：补充 CHAIN_BETA/);
    const agyId = store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId;
    assert.equal(readPendingCrossRuntimeHandoff(agyId), null);

    // Hop 2: agy -> doubao
    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff doubao', 'om_hop2'), '/handoff doubao', deps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    const doubaoId = store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId;
    const pendingHop2 = readPendingCrossRuntimeHandoff(doubaoId);
    assert.ok(pendingHop2);
    assert.match(pendingHop2!.inlineContext, /阶段二：补充 CHAIN_BETA/);
    assert.match(pendingHop2!.inlineContext, /HANDLED_1/);
    // Must not nest old <codelark_handoff> tags inside new one.
    assert.equal((pendingHop2!.inlineContext.match(/<codelark_handoff /g) || []).length, 1);

    // Returning to original claude session still points to s1.
    await handleBridgeCommand(adapter, inboundMessage(address, '/runtime claude', 'om_back'), '/runtime claude', deps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    assert.equal(store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId, s1.id);
  });

  it('truncates Codex handoff history to the replied card checkpoint when replying to an earlier card', async () => {
    const codexHome = process.env.CODEX_HOME!;
    const threadId = '019e824e-10ef-7430-985d-4349ce6a7777';
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '25');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rolloutPath = path.join(sessionsDir, `rollout-2026-12-25T13-00-00-${threadId}.jsonl`);
    const lineMeta = JSON.stringify({ timestamp: '2026-12-25T05:00:00.000Z', type: 'session_meta', payload: { id: threadId, cwd: os.tmpdir() } });
    const lineU1 = JSON.stringify({ timestamp: '2026-12-25T05:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: '第一轮问题 BEFORE_CUTOFF' } });
    const lineA1 = JSON.stringify({ timestamp: '2026-12-25T05:00:02.000Z', type: 'event_msg', payload: { type: 'agent_message', message: '第一轮回答 ANSWER_BEFORE' } });
    const lineU2 = JSON.stringify({ timestamp: '2026-12-25T05:00:03.000Z', type: 'event_msg', payload: { type: 'user_message', message: '第二轮问题 AFTER_CUTOFF_MUST_NOT_APPEAR' } });
    const lineA2 = JSON.stringify({ timestamp: '2026-12-25T05:00:04.000Z', type: 'event_msg', payload: { type: 'agent_message', message: '第二轮回答 AFTER_ANSWER' } });
    fs.writeFileSync(rolloutPath, [lineMeta, lineU1, lineA1, lineU2, lineA2].join('\n') + '\n', 'utf-8');
    try {
      const cryptoMod = await import('node:crypto');
      const sigA1 = cryptoMod.createHash('sha1').update(lineA1).digest('hex');
      const { saveCardForkCheckpoint } = await import('../../../../storage/card-fork-checkpoints.js');
      const store = initBridgeTestContext();
      const session = store.createSession('Codex Checkpoint', 'test-model', '', os.tmpdir());
      store.updateSessionCodexThreadId(session.id, threadId);
      store.updateSession(session.id, { runtime_status: 'idle', health_status: 'completed' }, { touch: false });
      const address = { channelType: 'feishu' as const, chatId: 'chat-ckpt-handoff', userId: 'ou_u' };
      store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
      saveCardForkCheckpoint({
        channelType: 'feishu',
        chatId: address.chatId,
        messageId: 'om_card_turn1',
        sessionId: session.id,
        threadId,
        signature: sigA1,
        status: 'completed',
        sealedAt: Date.now(),
      });

      const adapter = new RecordingAdapter();
      await handleBridgeCommand(
        adapter,
        { ...inboundMessage(address, '/handoff agy', 'om_reply_handoff'), replyToMessageId: 'om_card_turn1' },
        '/handoff agy',
        { getActiveTask: () => undefined, diagnoseSessionHealth: async () => null, diagnoseAllActiveSessions: async () => [] },
      );
      await _testOnlyWaitForDeliveryQueuesForTests(adapter);
      const targetId = store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId;
      const pending = readPendingCrossRuntimeHandoff(targetId);
      assert.ok(pending);
      assert.equal(pending!.totalMessageCount, 2);
      assert.match(pending!.inlineContext, /BEFORE_CUTOFF/);
      assert.match(pending!.inlineContext, /ANSWER_BEFORE/);
      assert.doesNotMatch(pending!.inlineContext, /AFTER_CUTOFF_MUST_NOT_APPEAR/);
    } finally {
      fs.rmSync(rolloutPath, { force: true });
    }
  });

  it('anchors first user goal on char-budget overflow and keeps tmuxInlineContext line-compact for CODELARK_CODEX_APP_SERVER=0', async () => {
    const store = initBridgeTestContext();
    const s = store.createSession('Char Budget', '', '', os.tmpdir(), undefined, { activeRuntime: 'agy' });
    const b = store.upsertChannelChat({ channelType: 'feishu', chatId: 'chat-char-budget', bridgeSessionId: s.id });
    store.addMessage(s.id, 'user', 'INITIAL_GOAL_ANCHOR_9988：排查跨 runtime 续接性能');
    store.addMessage(s.id, 'assistant', '收到初始目标。');
    for (let i = 1; i <= 5; i += 1) {
      const multiLine = Array.from({ length: 30 }, (_, idx) => '第' + i + '轮行' + (idx + 1) + '：' + '详细日志内容'.repeat(12)).join('\n');
      store.addMessage(s.id, 'user', '用户多行输入 ' + i + '\n' + multiLine);
      store.addMessage(s.id, 'assistant', '助手多行回复 ' + i + '\n' + multiLine);
    }
    const transcript = extractSessionHandoffTranscript({ session: store.getSession(s.id)!, binding: b, store });
    const pending = prepareCrossRuntimeHandoff({
      transcript,
      targetSessionId: 'target-codex-tmux',
      targetRuntime: 'codex',
      maxInlineMessages: 24,
    });
    assert.match(pending.inlineContext, /INITIAL_GOAL_ANCHOR_9988/, 'char-budget overflow must still preserve initial user goal');
    assert.match(pending.tmuxInlineContext, /INITIAL_GOAL_ANCHOR_9988/, 'tmux envelope must preserve initial user goal');
    const tmuxLineCount = pending.tmuxInlineContext.split('\n').length;
    assert.ok(tmuxLineCount <= 30, 'expected compact tmux envelope <= 30 lines, got ' + tmuxLineCount);
    const mirrorRendered = formatUserPromptForDisplay(pending.tmuxInlineContext + '\n\n继续查下一步');
    assert.match(mirrorRendered, /跨 Runtime 续接/);
    assert.match(mirrorRendered, /继续查下一步/);
    assert.doesNotMatch(mirrorRendered, /<codelark_handoff/);

    const prevAppServer = process.env.CODELARK_CODEX_APP_SERVER;
    process.env.CODELARK_CODEX_APP_SERVER = '0';
    let capturedPrompt = '';
    try {
      const s2Store = initBridgeTestContext({
        llm: {
          streamChat(params) {
            capturedPrompt = params.prompt;
            return new ReadableStream({
              start(controller) {
                params.onInputAccepted?.();
                controller.enqueue(sseEvent('text', 'ok'));
                controller.enqueue(sseEvent('result', { session_id: 'codex-t1' }));
                controller.close();
              },
            });
          },
        },
      });
      const targetCodex = s2Store.createSession('Codex Target', 'test-model', '', os.tmpdir(), undefined, { activeRuntime: 'codex' });
      createConfigService({ migrate: false }).set({ kind: 'session', sessionId: targetCodex.id }, { runtime: { agent: 'codex', codex: { provider: '' } } });
      const addr = { channelType: 'feishu' as const, chatId: 'chat-codex-tmux-env', userId: 'ou_u' };
      s2Store.upsertChannelChat({ ...addr, bridgeSessionId: targetCodex.id });
      prepareCrossRuntimeHandoff({
        transcript,
        targetSessionId: targetCodex.id,
        targetRuntime: 'codex',
      });
      const adapter = new RecordingAdapter();
      await manager.handleMessageWithoutDeliveryWait(adapter, inboundMessage(addr, '请继续', 'om_tmux_env_1'));
      assert.ok(capturedPrompt.includes('<codelark_handoff '));
      assert.ok(capturedPrompt.split('\n').length <= 35, 'expected tmux-compact prompt lines <= 35, got ' + capturedPrompt.split('\n').length);
    } finally {
      if (prevAppServer === undefined) delete process.env.CODELARK_CODEX_APP_SERVER;
      else process.env.CODELARK_CODEX_APP_SERVER = prevAppServer;
    }
  });

  it('handles empty history, same-runtime guard, running-turn --force guard, status, and cancel', async () => {
    const store = initBridgeTestContext();
    const s = store.createSession('Guard Session', '', '', os.tmpdir(), undefined, { activeRuntime: 'claude' });
    const address = { channelType: 'feishu' as const, chatId: 'chat-guards', userId: 'ou_u' };
    store.upsertChannelChat({ ...address, bridgeSessionId: s.id });
    const adapter = new RecordingAdapter();
    const baseDeps = {
      getActiveTask: () => undefined as any,
      diagnoseSessionHealth: async () => null,
      diagnoseAllActiveSessions: async () => [],
    };

    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff agy', 'om_g1'), '/handoff agy', baseDeps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    assert.match(adapter.sent.at(-1)!.text, /还没有可提取的对话历史/);

    store.addMessage(s.id, 'user', '测试守卫逻辑');
    store.addMessage(s.id, 'assistant', '明白。');

    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff claude', 'om_g2'), '/handoff claude', baseDeps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    assert.match(adapter.sent.at(-1)!.text, /已经处于 Claude Code/);

    store.updateSession(s.id, { runtime_status: 'running' }, { touch: false });
    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff agy', 'om_g3'), '/handoff agy', baseDeps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    assert.equal(store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId, s.id);

    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff agy --force', 'om_g4'), '/handoff agy --force', baseDeps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    const agyId = store.getChannelChat(address.channelType, address.chatId)!.bridgeSessionId;
    assert.notEqual(agyId, s.id);
    assert.ok(readPendingCrossRuntimeHandoff(agyId));

    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff status', 'om_g5'), '/handoff status', baseDeps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    assert.match(adapter.sent.at(-1)!.text, /Claude Code/);

    await handleBridgeCommand(adapter, inboundMessage(address, '/handoff cancel', 'om_g6'), '/handoff cancel', baseDeps);
    await _testOnlyWaitForDeliveryQueuesForTests(adapter);
    assert.match(adapter.sent.at(-1)!.text, /已取消/);
    assert.equal(readPendingCrossRuntimeHandoff(agyId), null);
  });
});
