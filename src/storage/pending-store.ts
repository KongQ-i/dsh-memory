/**
 * `pending.md` 的读写（v6 §5.4）。
 *
 * 队列是单文件、按行存放；状态流转本身在 `core/pending.ts`，这里只负责落盘。
 * 写入走同目录原子替换，读取逐行严格解析——坏行不会被静默跳过。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PendingEntry } from '../contracts.ts';
import { writeFileAtomic } from './atomic.ts';
import { parsePendingDocument, serializePendingLine } from './format.ts';

const PENDING_FILE = 'pending.md';

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export async function readPending(root: string): Promise<readonly PendingEntry[]> {
  try {
    return parsePendingDocument(await readFile(join(root, PENDING_FILE), 'utf8'));
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return [];
    throw error;
  }
}

export function renderPending(entries: readonly PendingEntry[]): string {
  return entries.length === 0 ? '' : `${entries.map(serializePendingLine).join('\n')}\n`;
}

export async function writePending(root: string, entries: readonly PendingEntry[]): Promise<void> {
  await writeFileAtomic(join(root, PENDING_FILE), renderPending(entries));
}

/** 追加一条并保持原有顺序；已存在同 runId + 同候选的行不会被重复写入。 */
export async function appendPending(root: string, entry: PendingEntry): Promise<boolean> {
  const entries = [...await readPending(root)];
  const duplicate = entries.some(existing => existing.runId === entry.runId
    && existing.candidate.key === entry.candidate.key
    && existing.candidate.value === entry.candidate.value);
  if (duplicate)
    return false;
  entries.push(entry);
  await writePending(root, entries);
  return true;
}

/** 可写回队列的条目：queued 与 stale。 */
export function queuedOrStale(entries: readonly PendingEntry[]): readonly PendingEntry[] {
  return entries.filter(entry => entry.status.kind === 'queued' || entry.status.kind === 'stale');
}
