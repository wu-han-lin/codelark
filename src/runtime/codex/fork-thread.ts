import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CODELARK_HOME } from '../../configuration/paths.js';
import { getCodexSessionByThreadId } from './session-index.js';
import { resolveCodexCliExecutable } from './cli-executable.js';
import { buildCodexTuiEnv } from './tmux-provider.js';
import { prepareCodexLocalAppServer } from './app-server-local.js';
import { CodexAppServerClient } from './app-server-client.js';

/** Retain native records (including compaction and tool results), never a text summary. */
export function readCodexForkPrefix(filePath: string, threadId: string, signature: string): string {
  const input = fs.readFileSync(filePath, 'utf8');
  const lines = input.split('\n');
  // An active writer may have an incomplete trailing line. It is never a checkpoint.
  if (!input.endsWith('\n')) lines.pop();
  const retained: string[] = [];
  let checkedMeta = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const record = JSON.parse(trimmed) as { type?: string; payload?: { id?: string } };
    if (!checkedMeta) {
      if (record.type !== 'session_meta' || record.payload?.id !== threadId) {
        throw new Error('原始 Codex 历史与卡片的 thread 不一致。');
      }
      checkedMeta = true;
    }
    retained.push(trimmed);
    if (crypto.createHash('sha1').update(trimmed).digest('hex') === signature) {
      return `${retained.join('\n')}\n`;
    }
  }
  throw new Error('原始 Codex 历史中找不到该卡片的边界，未使用当前最新历史替代。');
}

export async function forkCodexThreadAtCheckpoint(options: {
  threadId: string;
  signature: string;
  workingDirectory: string;
}): Promise<{ threadId: string }> {
  const source = getCodexSessionByThreadId(options.threadId);
  if (!source) throw new Error('找不到卡片对应的本地 Codex 历史。');
  const prefix = readCodexForkPrefix(source.filePath, options.threadId, options.signature);
  const tempRoot = path.join(CODELARK_HOME, 'runtime', 'forks');
  fs.mkdirSync(tempRoot, { recursive: true, mode: 0o700 });
  const directory = fs.mkdtempSync(path.join(tempRoot, 'checkpoint-'));
  const snapshot = path.join(directory, path.basename(source.filePath));
  fs.writeFileSync(snapshot, prefix, { mode: 0o600 });
  try {
    const endpoint = await prepareCodexLocalAppServer({
      executable: resolveCodexCliExecutable({ requireInstalled: true }),
      env: buildCodexTuiEnv(),
    });
    if (!endpoint) throw new Error('当前 Codex 不支持原生分叉接口，请升级 Codex CLI。');
    const client = await CodexAppServerClient.connect(endpoint);
    try {
      // Fork from the immutable prefix, not the live source thread which may advance.
      const result = await client.request<{ thread: { id: string } }>('thread/fork', {
        threadId: options.threadId,
        path: snapshot,
        cwd: options.workingDirectory,
        persistExtendedHistory: true,
        deferGoalContinuation: true,
      });
      const threadId = result.thread?.id;
      if (!threadId || threadId === options.threadId) throw new Error('Codex 未返回独立的分支 thread。');
      await client.request('thread/unsubscribe', { threadId });
      return { threadId };
    } finally { client.close(); }
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
}
