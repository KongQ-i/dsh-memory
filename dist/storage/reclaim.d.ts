import type { MemoryConfig } from '../config.js';
export interface ReclaimSpaceResult {
    /** 本次先做的同类整合掉了多少条。 */
    readonly merged: number;
    /** 实际删除的条目数。 */
    readonly removed: number;
    /** 回收后 INDEX 的条数。 */
    readonly rows: number;
    /** config.memory_max_entries。 */
    readonly capacity: number;
    /** 为什么没删：没有 INDEX（undefined）、INDEX 解析失败、或本来就够空。 */
    readonly skipped?: string;
}
/**
 * 回收空间。
 *
 * @param root 记忆库目录。
 * @param options 见 ReclaimSpaceOptions（options.d.ts）。
 * @returns 整合掉多少条、删掉多少条、删后 INDEX 行数、容量；`skipped` 说明为什么没删。
 */
export declare function reclaimSpace(root: string, options?: {
    readonly config?: Partial<MemoryConfig> | MemoryConfig;
    readonly now?: string;
    readonly targetFreeRatio?: number;
    readonly maxRemovals?: number;
}): Promise<ReclaimSpaceResult>;
