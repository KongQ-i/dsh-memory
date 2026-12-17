/**
 * 导入黑名单。
 *
 * 每日自动同步会把本机其他工具的记忆一遍遍扫进来；如果某条源或某个主题
 * 反复出现且用户不想保留，可以在记忆库根目录放 `.import-ignore.json` 排除它：
 *
 *   {
 *     "sources": ["qoder:C:\\Users\\me\\.qoder\\memory\\user-profile.md"],
 *     "topics": ["coc-publication", "sites-session-binding"]
 *   }
 *
 * - `sources` 精确匹配源 id（`memory_import_scan` 返回的 id）
 * - `topics` 精确匹配记忆主题（候选的 key）
 * - 文件缺失、损坏或缺字段都按「没有黑名单」处理，不阻断导入
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const IMPORT_IGNORE_FILE = '.import-ignore.json';

export interface ImportIgnoreList {
  readonly sources: readonly string[];
  readonly topics: readonly string[];
}

export const EMPTY_IGNORE_LIST: ImportIgnoreList = Object.freeze({ sources: [], topics: [] });

function stringList(value: unknown): string[] {
  if (!Array.isArray(value))
    return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item !== '');
}

export async function readImportIgnore(root: string): Promise<ImportIgnoreList> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, IMPORT_IGNORE_FILE), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null)
      return EMPTY_IGNORE_LIST;
    const value = parsed as Record<string, unknown>;
    return { sources: stringList(value.sources), topics: stringList(value.topics) };
  }
  catch {
    return EMPTY_IGNORE_LIST;
  }
}

export function isIgnoredSource(id: string, list: ImportIgnoreList): boolean {
  return list.sources.includes(id);
}

export function isIgnoredTopic(topic: string, list: ImportIgnoreList): boolean {
  return list.topics.includes(topic);
}

export function hasAnyRule(list: ImportIgnoreList): boolean {
  return list.sources.length > 0 || list.topics.length > 0;
}
