/**
 * 记忆库只读状态：面板与 `memory_status` 工具共用同一份实现。
 *
 * 失败只报告类别，不回显文件内容（v6 §7.1）。
 *
 * 面板星图需要逐条记忆（时间 / 主题 / 区 / 标签），所以状态里带一份精简视图：
 * 只给面板渲染用的字段，摘要截断到 120 字，不返回正文路径之外的任何磁盘内容。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseIndexTable } from './format.ts';

const SUMMARY_LIMIT = 120;

/** 面板星图的单颗星：一条记忆的最小视图。 */
export interface MemoryStarView {
  readonly id: string;
  readonly topic: string;
  readonly summary: string;
  readonly zone: string;
  readonly tags: readonly string[];
  readonly pin: boolean;
  readonly confidence: string;
  readonly rep: number;
  readonly createdAt: string;
  readonly lastReinforcedAt: string;
}

export interface IndexStatus {
  readonly ok: boolean;
  readonly root: string;
  readonly indexPath: string;
  readonly indexExists: boolean;
  readonly rows: number;
  readonly hot: number;
  readonly faded: number;
  readonly pinned: number;
  readonly newestReinforcedAt: string | null;
  readonly generatedAt: string;
  /** 逐条记忆的精简视图，按创建时间升序。 */
  readonly entries: readonly MemoryStarView[];
  /** 失败类别的简短说明，不含文件内容。 */
  readonly problem?: string;
}

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export async function readIndexStatus(
  root: string,
  read: (path: string) => Promise<string> = path => readFile(path, 'utf8'),
  now: () => Date = () => new Date(),
): Promise<IndexStatus> {
  const indexPath = join(root, 'INDEX.md');
  const base = {
    root,
    indexPath,
    generatedAt: now().toISOString(),
    rows: 0,
    hot: 0,
    faded: 0,
    pinned: 0,
    newestReinforcedAt: null,
    entries: [],
  };
  let text: string;
  try {
    text = await read(indexPath);
  }
  catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT')
      return { ...base, ok: true, indexExists: false };
    return { ...base, ok: false, indexExists: false, problem: `无法读取 INDEX（${code ?? '未知错误'}）` };
  }
  try {
    const entries = parseIndexTable(text);
    const stars = entries
      .map(entry => ({
        id: entry.id,
        topic: clip(entry.topic, 40),
        summary: clip(entry.summary, SUMMARY_LIMIT),
        zone: entry.zone,
        tags: entry.tags.slice(0, 6),
        pin: entry.pin,
        confidence: entry.confidence,
        rep: entry.rep,
        createdAt: entry.createdAt,
        lastReinforcedAt: entry.lastReinforcedAt,
      }))
      .sort((left, right) => (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0));
    return {
      ...base,
      ok: true,
      indexExists: true,
      rows: entries.length,
      hot: entries.filter(entry => entry.zone === 'hot').length,
      faded: entries.filter(entry => entry.zone === 'faded').length,
      pinned: entries.filter(entry => entry.pin).length,
      newestReinforcedAt: entries.reduce<string | null>(
        (latest, entry) => (latest === null || entry.lastReinforcedAt > latest ? entry.lastReinforcedAt : latest),
        null,
      ),
      entries: stars,
    };
  }
  catch {
    return { ...base, ok: false, indexExists: true, problem: 'INDEX 不符合 13 列契约，需要人工核对' };
  }
}

export function refusedStatus(root: string, problems: readonly string[]): IndexStatus {
  return {
    ok: false,
    root,
    indexPath: join(root, 'INDEX.md'),
    indexExists: false,
    rows: 0,
    hot: 0,
    faded: 0,
    pinned: 0,
    newestReinforcedAt: null,
    generatedAt: new Date().toISOString(),
    entries: [],
    problem: problems.join('；'),
  };
}
