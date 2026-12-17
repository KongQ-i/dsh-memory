/**
 * 正文读取：同时覆盖 facts.md（热区）与 faded.md（冷区）。
 *
 * 早期实现只读 facts.md，导致冷区条目不参与去重/更新，重复导入会再造一条热区记忆。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BodyLine } from '../contracts.ts';
import { parseBodyDocument } from './format.ts';

export const BODY_FILES: readonly ['facts.md', 'faded.md'] = ['facts.md', 'faded.md'];

export interface BodyState {
  readonly bodyTexts: Record<string, string | null>;
  readonly bodies: readonly BodyLine[];
  readonly fileOf: Map<string, string>;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export async function readBodyState(root: string): Promise<BodyState> {
  const bodyTexts: Record<string, string | null> = {};
  const bodies: BodyLine[] = [];
  const fileOf = new Map<string, string>();
  for (const file of BODY_FILES) {
    let text: string | null = null;
    try {
      text = await readFile(join(root, file), 'utf8');
    }
    catch (error) {
      if (errorCode(error) !== 'ENOENT')
        throw error;
    }
    bodyTexts[file] = text;
    if (text === null)
      continue;
    for (const body of parseBodyDocument(text)) {
      bodies.push(body);
      fileOf.set(body.id, file);
    }
  }
  return { bodyTexts, bodies, fileOf };
}

/** 正文行数，用于 facts_max_lines / faded_max_lines 的准入保护。 */
export function countBodyLines(bodyTexts: Record<string, string | null>): { facts: number; faded: number } {
  const count = (text: string | null): number => text === null ? 0 : text.split('\n').filter(line => line.trim() !== '').length;
  return { facts: count(bodyTexts['facts.md'] ?? null), faded: count(bodyTexts['faded.md'] ?? null) };
}
