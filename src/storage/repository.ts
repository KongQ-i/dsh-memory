/**
 * MemoryRepository 的文件实现：读 INDEX、按 id 读正文、追加命中。
 *
 * 摘要的权威是正文生成、INDEX 存快照（v6 §2），而正文行格式没有摘要列，
 * 所以 `readEntry` 用 INDEX 里的摘要补齐 `MemoryBody.summary`，不重新生成。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Hit, IndexEntry, MemoryBody } from '../contracts.ts';
import type { MemoryRepository } from '../adapters/ports.ts';
import { parseBodyDocument, parseIndexTable } from './format.ts';
import { appendHitLine } from './hits.ts';

const BODY_FILES = ['facts.md', 'faded.md'];

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

async function readText(root: string, relative: string): Promise<string | null> {
  try {
    return await readFile(join(root, relative), 'utf8');
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null;
    throw error;
  }
}

export async function readIndex(root: string): Promise<readonly IndexEntry[]> {
  const text = await readText(root, 'INDEX.md');
  return text === null ? [] : parseIndexTable(text);
}

export async function readEntry(root: string, id: string): Promise<MemoryBody | null> {
  const entry = (await readIndex(root)).find(candidate => candidate.id === id);
  if (entry === undefined)
    return null;
  for (const file of BODY_FILES) {
    const text = await readText(root, file);
    if (text === null)
      continue;
    const body = parseBodyDocument(text).find(candidate => candidate.id === id);
    if (body !== undefined)
      return { ...body, summary: entry.summary };
  }
  return null;
}

export async function appendHit(root: string, hit: Hit): Promise<void> {
  await appendHitLine(root, hit);
}

export function createMemoryRepository(root: string): MemoryRepository {
  return {
    readIndex: () => readIndex(root),
    readEntry: id => readEntry(root, id),
    appendHit: hit => appendHit(root, hit),
  };
}
