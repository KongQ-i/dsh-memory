import type { MemoryConfig } from '../config.js';
/** 标记文件：记录最近一次整合的自然日与统计。 */
export declare const CONSOLIDATE_MARKER = ".consolidate.json";
/** 去重日志：被合并掉的条目留痕，便于人工复核。 */
export declare const CONSOLIDATE_LOG = "consolidate.log";
export declare function dayKey(date: Date, timeZone: string): string;
export interface ConsolidateResult {
    readonly ran: boolean;
    readonly clusters?: number;
    readonly merged?: number;
    readonly skipped?: string;
    readonly reason?: string;
    readonly merges?: readonly {
        readonly survivor: string;
        readonly removed: readonly string[];
        readonly score: number;
    }[];
    readonly problem?: string;
}
/**
 * 执行一次整合。
 *
 * @returns 统计。`ran:false` 表示今天已经跑过。
 */
export declare function consolidateOnce(root: string, options?: {
    readonly config?: Partial<MemoryConfig> | MemoryConfig;
    readonly now?: Date;
    readonly force?: boolean;
    readonly threshold?: number;
    readonly maxMerges?: number;
    /** 宿主卸载时中止等锁。 */
    readonly shouldStop?: () => boolean;
}): Promise<ConsolidateResult>;
/**
 * 启动时调用：只做「今天还没跑过」的整合，失败吞掉。
 *
 * 第三参数兼容两种调用：旧调用传 `Date`（可再在第四参传 threshold）；
 * 新调用可直接传阈值 `number`。阈值最终透传给 `consolidateOnce`。
 */
export declare function consolidateOnFirstRun(root: string, config?: Partial<MemoryConfig> | MemoryConfig, nowOrThreshold?: Date | number, threshold?: number, gate?: {
    readonly shouldStop?: () => boolean;
}): Promise<ConsolidateResult>;
