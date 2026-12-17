import type { MemoryConfig } from '../config.js';
import type { BodyLine, Candidate, IndexEntry } from '../contracts.js';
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
export declare function classifyCandidates(candidates: readonly Candidate[], existing: readonly ExistingEntry[]): readonly ClassifiedCandidate[];
/**
 * 批次内配额判定。
 * `usage` 由持久化的配额账本提供，使 new_per_hour / new_per_day 成为跨调用的
 * 真实时间窗口限制，而不是"每次调用各算一次"。O(n) 实现，避免大批量导入退化。
 */
export declare function applyQuota(classified: readonly ClassifiedCandidate[], config?: MemoryConfig, usage?: {
    hour: number;
    day: number;
}): QuotaResult;
