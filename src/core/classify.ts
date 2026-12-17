/**
 * 候选分类与配额（v6 §6.4 第 5、6 步）。
 *
 * 2026-11-20 用户确认：同 key 且值相同为重复，值不同即更新（旧值在提交流程里
 * 写 reconcile.log 留痕），不引入启发式冲突判定。
 *
 * 批内同 key 只处理第一条：同一批里互相覆盖没有意义，后面的按重复丢弃。
 */
import { DEFAULT_CONFIG } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { BodyLine, Candidate, IndexEntry } from '../contracts.ts';

export interface ExistingEntry {
  readonly entry: IndexEntry;
  readonly body: BodyLine;
}

export type CandidateKind = 'created' | 'updated' | 'duplicate';

export interface ClassifiedCandidate {
  readonly candidate: Candidate;
  readonly kind: CandidateKind;
  readonly existingId: string | null;
}

export interface QuotaResult {
  readonly accepted: readonly ClassifiedCandidate[];
  readonly deferred: readonly ClassifiedCandidate[];
  /** 本批实际新增的条数，调用方据此写入跨调用配额账本。 */
  readonly created: number;
}

export function classifyCandidates(
  candidates: readonly Candidate[],
  existing: readonly ExistingEntry[],
): readonly ClassifiedCandidate[] {
  const byKey = new Map<string, ExistingEntry>();
  for (const item of existing) {
    if (!byKey.has(item.body.key))
      byKey.set(item.body.key, item);
  }
  const seen = new Set<string>();
  const result: ClassifiedCandidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.key)) {
      result.push({ candidate, kind: 'duplicate', existingId: null });
      continue;
    }
    seen.add(candidate.key);
    const match = byKey.get(candidate.key);
    if (match === undefined) {
      result.push({ candidate, kind: 'created', existingId: null });
      continue;
    }
    result.push({
      candidate,
      kind: match.body.value === candidate.value ? 'duplicate' : 'updated',
      existingId: match.entry.id,
    });
  }
  return result;
}

/**
 * 批次内配额判定。
 * `usage` 由持久化的配额账本提供，使 new_per_hour / new_per_day 成为跨调用的
 * 真实时间窗口限制，而不是"每次调用各算一次"。O(n) 实现，避免大批量导入退化。
 */
export function applyQuota(
  classified: readonly ClassifiedCandidate[],
  config: MemoryConfig = DEFAULT_CONFIG,
  usage: { hour: number; day: number } = { hour: 0, day: 0 },
): QuotaResult {
  const accepted: ClassifiedCandidate[] = [];
  const deferred: ClassifiedCandidate[] = [];
  let created = 0;
  let updated = 0;
  let nonDuplicate = 0;
  const hourBudget = Math.max(0, config.new_per_hour - (usage.hour ?? 0));
  const dayBudget = Math.max(0, config.new_per_day - (usage.day ?? 0));
  for (const item of classified) {
    if (item.kind === 'duplicate') {
      accepted.push(item);
      continue;
    }
    const isCreated = item.kind === 'created';
    const overCreated = isCreated && (created >= hourBudget || created >= dayBudget);
    const overUpdated = !isCreated && updated >= config.batch_update;
    const overTotal = nonDuplicate >= config.batch_total;
    if (overCreated || overUpdated || overTotal) {
      deferred.push(item);
      continue;
    }
    if (isCreated)
      created += 1;
    else
      updated += 1;
    nonDuplicate += 1;
    accepted.push(item);
  }
  return { accepted, deferred, created };
}
