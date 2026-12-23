import type { MemoryConfig } from '../config.js';
export interface ReclaimSpaceResult {
    /** 本次强制整合掉的条目数（这些条目也已移入回收站）。 */
    readonly merged: number;
    /** 本次为腾出空间而从活跃库移除的条目数（已移入回收站，不是永久清除）。 */
    readonly removed: number;
    /** 本次移入回收站的总条目数 = merged + removed。 */
    readonly trashed: number;
    /** 回收后 INDEX 的条数。 */
    readonly rows: number;
    /** config.memory_max_entries。 */
    readonly capacity: number;
    /** 为什么没腾空：'enough-space'（含整合后已够空）、'bad-index'，或没有可回收条目时缺省。 */
    readonly skipped?: string;
}
/** 已提交进度（并发冲突/失败时随 ReclaimConflictError 返回）。 */
export interface ReclaimProgress {
    readonly merged: number;
    readonly removed: number;
    readonly trashed: number;
    readonly rows: number;
    readonly capacity: number;
    /** 本次调用是否已有变更提交（例如强制整合已落盘但腾空未完成）。 */
    readonly committed: boolean;
}
export type ReclaimConflictCode = 'reclaim-busy' | 'reclaim-conflict';
/**
 * 手工回收的结构化忙/冲突错误（不再裸 500）。
 * 调用方（host / 面板）可据此返回 409 并带上 `progress` 已提交进度。
 */
export declare class ReclaimConflictError extends Error {
    readonly code: ReclaimConflictCode;
    readonly busy: boolean;
    readonly progress: ReclaimProgress;
    constructor(code: ReclaimConflictCode, message: string, progress: ReclaimProgress);
}
export declare function isReclaimConflictError(error: unknown): error is ReclaimConflictError;
/**
 * 回收空间。
 *
 * @param root 记忆库目录。
 * @param options 配置 / now / targetFreeRatio / maxRemovals。
 * @returns `merged`（强制整合）、`removed`（为腾空移出活跃库）、`trashed`（移入回收站总数）、
 *          `rows`、`capacity`，以及可选的 `skipped`。
 * @throws ReclaimConflictError 锁忙（code='reclaim-busy'）或整合后腾空冲突/失败（code='reclaim-conflict'），
 *         均带 `progress` 已提交进度。
 */
export declare function reclaimSpace(root: string, options?: {
    readonly config?: Partial<MemoryConfig> | MemoryConfig;
    readonly now?: string;
    readonly targetFreeRatio?: number;
    readonly maxRemovals?: number;
}): Promise<ReclaimSpaceResult>;
