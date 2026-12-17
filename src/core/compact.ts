/**
 * 正文去重（v6 §7.4 的 compact）。
 *
 * 只合并同一 id 的多条正文，保留首次出现的位置与最后一次出现的内容；
 * **不做任何状态流转**——移冷与删除只能由归档状态机执行。
 */
import type { BodyLine } from '../contracts.ts';

export interface DedupeResult {
  readonly kept: readonly BodyLine[];
  readonly removed: readonly BodyLine[];
}

export function dedupeBodies(bodies: readonly BodyLine[]): DedupeResult {
  const positions = new Map<string, number>();
  const kept: BodyLine[] = [];
  const removed: BodyLine[] = [];
  for (const body of bodies) {
    const existing = positions.get(body.id);
    if (existing === undefined) {
      positions.set(body.id, kept.length);
      kept.push(body);
      continue;
    }
    removed.push(kept[existing] as BodyLine);
    kept[existing] = body;
  }
  return { kept, removed };
}

/** 同一 key 出现多条时保留最近更新的一条，其余计入 removed。 */
export function dedupeByKey(bodies: readonly BodyLine[]): DedupeResult {
  const positions = new Map<string, number>();
  const kept: BodyLine[] = [];
  const removed: BodyLine[] = [];
  for (const body of bodies) {
    const existing = positions.get(body.key);
    if (existing === undefined) {
      positions.set(body.key, kept.length);
      kept.push(body);
      continue;
    }
    const current = kept[existing] as BodyLine;
    // 时间相同保留先出现的一条：没有"更新"，就不该改变顺序。
    if (body.updatedAt > current.updatedAt) {
      removed.push(current);
      kept[existing] = body;
    }
    else {
      removed.push(body);
    }
  }
  return { kept, removed };
}
