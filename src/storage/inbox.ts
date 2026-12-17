/**
 * `inbox.md` 的读写：自动提取出来的候选记忆，等用户确认后才进正式库。
 *
 * 和 `pending.md` 不同——那个是归档失败的重试队列，带 runId/事务语义；
 * 这个是「待用户拍板」的候选队列，一行一条 JSON，坏行直接拒绝而不是静默跳过。
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { withArchiveLock } from './lock.ts';
import { assertRootWritable } from './paths.ts';

export type InboxStatus = 'pending' | 'accepted' | 'rejected';

export interface InboxEntry {
  readonly id: string;
  readonly topic: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly confidence: string;
  readonly reason: string;
  readonly source: Record<string, unknown>;
  readonly status: InboxStatus;
  readonly createdAt: string;
}

export type InboxDraft = Omit<InboxEntry, 'id' | 'status' | 'createdAt'> & {
  readonly id?: string;
  readonly status?: InboxStatus;
  readonly createdAt?: string;
};

const INBOX_FILE = 'inbox.md';

/**
 * inbox 的读-改-写必须在锁内完成：自动提取每 60 秒追加一次，
 * 面板随时可能接受/拒绝一条；两边并发时后写覆盖前写，会静默丢掉用户的决定或新候选。
 *
 * 用独立的锁目录而不是归档锁：归档可能持锁几十秒，inbox 写入不该被它挡下。
 */
export const INBOX_LOCK_DIR: string = '.inbox.lock';

function inboxLockDir(root: string): string {
  return join(root, INBOX_LOCK_DIR);
}

async function mutateInbox<T>(root: string, mutate: (entries: InboxEntry[]) => Promise<T>): Promise<T> {
  assertRootWritable(root);
  // 同进程内的并发写要排队：锁是「谁先 mkdir 谁持有」，后到者必须等而不是直接失败。
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      return await withArchiveLock(inboxLockDir(root), {
        runId: `inbox-${randomUUID()}`, pid: process.pid,
        acquiredAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(),
      }, {
        now: new Date().toISOString(), ttlSeconds: 30, heartbeatSeconds: 5,
      }, async () => mutate(await readInbox(root)));
    }
    catch (error) {
      const busy = error instanceof Error && error.message.includes('归档锁被其他进程持有');
      if (!busy || Date.now() >= deadline)
        throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

export const INBOX_STATUSES: readonly InboxStatus[] = ['pending', 'accepted', 'rejected'];

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export function parseInboxLine(line: string): InboxEntry {
  let data: any;
  try {
    data = JSON.parse(line);
  }
  catch {
    throw new TypeError('inbox 行不是合法 JSON');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw new TypeError('inbox 行必须是对象');
  }
  if (typeof data.id !== 'string' || data.id.length === 0) {
    throw new TypeError('inbox 行缺少 id');
  }
  if (typeof data.topic !== 'string' || data.topic.trim().length === 0) {
    throw new TypeError('inbox 行缺少 topic');
  }
  if (typeof data.summary !== 'string' || data.summary.trim().length === 0) {
    throw new TypeError('inbox 行缺少 summary');
  }
  if (!Array.isArray(data.tags) || data.tags.some((tag: unknown) => typeof tag !== 'string')) {
    throw new TypeError('inbox 行的 tags 必须是字符串数组');
  }
  if (!INBOX_STATUSES.includes(data.status)) {
    throw new TypeError('inbox 行的 status 无效');
  }
  return {
    id: data.id,
    topic: data.topic,
    summary: data.summary,
    tags: data.tags,
    confidence: typeof data.confidence === 'string' ? data.confidence : '中',
    reason: typeof data.reason === 'string' ? data.reason : '',
    source: typeof data.source === 'object' && data.source !== null ? data.source : {},
    status: data.status,
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : new Date().toISOString(),
  };
}

export async function readInbox(root: string): Promise<InboxEntry[]> {
  try {
    const text = await readFile(join(root, INBOX_FILE), 'utf8');
    return text.split(/\r?\n/).filter(line => line.trim().length > 0).map(parseInboxLine);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return [];
    throw error;
  }
}

export function renderInbox(entries: readonly InboxEntry[]): string {
  return entries.length === 0 ? '' : `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`;
}

export async function writeInbox(root: string, entries: readonly InboxEntry[]): Promise<void> {
  await writeFileAtomic(join(root, INBOX_FILE), renderInbox(entries));
}

/** 待确认条目的内容指纹：id 不足以证明用户看到的内容未被替换时用它做条件更新。 */
export function inboxEntryDigest(entry: InboxEntry): string {
  return createHash('sha256').update(JSON.stringify([
    entry.id, entry.topic, entry.summary, entry.tags, entry.confidence,
    entry.reason, entry.source, entry.status, entry.createdAt,
  ]), 'utf8').digest('hex');
}

/**
 * 追加候选；同 topic 的 pending 会被新内容替换。
 *
 * 替换时生成新的 id（保留原 createdAt）：之前保留原 id 会让并发的「接受旧内容」
 * 在写完正式库后按同一个 id 把新来的未审阅内容一并标成 accepted（M4）。
 */
export async function appendInbox(root: string, entry: InboxDraft): Promise<{ entry: InboxEntry; replaced: boolean }> {
  return mutateInbox(root, async (entries) => {
    const index = entries.findIndex(existing => existing.status === 'pending' && existing.topic === entry.topic);
    if (index >= 0) {
      entries[index] = {
        ...entry,
        id: `c-${randomUUID().slice(0, 8)}`,
        createdAt: entries[index]!.createdAt,
      } as InboxEntry;
      await writeInbox(root, entries);
      return { entry: entries[index]!, replaced: true };
    }
    const record = { ...entry, id: entry.id || `c-${randomUUID().slice(0, 8)}` } as InboxEntry;
    entries.push(record);
    await writeInbox(root, entries);
    return { entry: record, replaced: false };
  });
}

export async function updateInboxStatus(
  root: string,
  id: string,
  status: InboxStatus,
  expectedDigest?: string,
): Promise<InboxEntry | null> {
  if (!INBOX_STATUSES.includes(status))
    throw new TypeError('inbox status 无效');
  return mutateInbox(root, async (entries) => {
    const index = entries.findIndex(entry => entry.id === id);
    if (index < 0)
      return null;
    // 条件更新：调用方审阅过的内容若已被同 id 改写（旧数据/外部手改），拒绝把新内容一并标处理。
    if (expectedDigest !== undefined && inboxEntryDigest(entries[index]!) !== expectedDigest)
      return null;
    entries[index] = { ...entries[index]!, status };
    await writeInbox(root, entries);
    return entries[index]!;
  });
}

export async function removeInbox(root: string, id: string): Promise<boolean> {
  return mutateInbox(root, async (entries) => {
    const next = entries.filter(entry => entry.id !== id);
    if (next.length === entries.length)
      return false;
    await writeInbox(root, next);
    return true;
  });
}

export function pendingOf(entries: readonly InboxEntry[]): InboxEntry[] {
  return entries.filter(entry => entry.status === 'pending');
}

/**
 * 收口 inbox：pending 永远保留，已处理的历史只留最近若干条。
 * 不清理的话，每提一次就多几行，一年后状态路由每次都要读一个大文件。
 */
export const INBOX_MAX_ENTRIES: number = 200;

export async function pruneInbox(root: string, limit: number = INBOX_MAX_ENTRIES): Promise<number> {
  return mutateInbox(root, async (entries) => {
    if (entries.length <= limit) return 0;
    const pending = entries.filter(entry => entry.status === 'pending');
    const resolved = entries.filter(entry => entry.status !== 'pending');
    const keepResolved = Math.max(0, limit - pending.length);
    // keepResolved === 0 时 slice(-0) 等于 slice(0)，会把整段 resolved 都留下，
    // 于是 pending ≥ limit 时这个函数永远删不掉任何东西。
    const keptResolved = keepResolved === 0 ? [] : resolved.slice(-keepResolved);
    const alive = new Set([...keptResolved, ...pending].map(entry => entry.id));
    const next = entries.filter(entry => alive.has(entry.id));
    await writeInbox(root, next);
    return entries.length - next.length;
  });
}
