import type { MemoryConfig } from '../config.js';
import type { Candidate, UtcInstant } from '../contracts.js';
export interface ImportBatchOptions {
    readonly now: UtcInstant;
    readonly runId: string;
    readonly session?: string;
    readonly config?: MemoryConfig;
}
export interface ImportBatchOutcome {
    readonly created: number;
    readonly updated: number;
    readonly duplicated: number;
    /** 已进入待重试队列（queued）的条数。 */
    readonly deferred: number;
    /** 待重试队列已满而被拒绝入队（未写入、旧队列保留）的条数。 */
    readonly rejected: number;
    /** 因主题已存在而被跳过、绝不覆盖的条数。 */
    readonly conflicted: number;
    /** 本次新建的条目 id。 */
    readonly ids: readonly string[];
}
/**
 * 外部导入冲突判定用的 key 归一化：统一全/半角（NFKC）、首尾与连续空白、大小写，
 * 避免同一主题因写法变体被当成新 key 再造一条近似重复记忆（L5）。
 * 只用于「是否已存在」比较，不改写实际落盘的 key。
 */
export declare function normalizeImportKey(key: string): string;
export declare function importCandidatesBatch(root: string, candidates: readonly Candidate[], options: ImportBatchOptions): Promise<ImportBatchOutcome>;
