import type { MemoryConfig } from '../config.js';
import type { Hit, IndexEntry, RecallResult, UtcInstant } from '../contracts.js';
import { type DecayPolicy } from './decay.js';
export { countSummaryWordHits, findTagPhraseSpans, matchTags, normalizeToken, parseTimeHint, splitSummaryWords, type TimeHint, type TimeWindowRange, } from './text-match.js';
export interface RecallQuery {
    readonly tokens: readonly string[];
    /** 原始查询文本（应只含当前用户消息）；用于时间提示独立词/引号判定与多词标签短语。 */
    readonly text?: string;
}
/**
 * 按查询命中的标签分组：命中标签即分区，只作提示/日志用途。
 * 匹配口径与 `matchTags` 一致：exact 或 prefix（标签以查询词开头）；不再接受
 * “查询词以标签开头”这类与打分不一致的双向前缀。
 */
export declare function partitionByTags(entries: readonly IndexEntry[], tokens: readonly string[], minSize?: number): {
    tags: string[];
    entries: IndexEntry[];
} | null;
export declare function recallFromIndex(entries: readonly IndexEntry[], query: RecallQuery, now: UtcInstant, decay?: DecayPolicy, config?: MemoryConfig): readonly RecallResult[];
/**
 * 全库召回 + 分区标签提示。`results` 始终来自全库排序（不会因某个分区 pool 存在
 * 就丢弃 pool 外候选）；`partitions` 只是 `partitionByTags` 命中的标签列表或 null。
 */
export declare function recallWithPartitions(entries: readonly IndexEntry[], query: RecallQuery, now: UtcInstant, decay?: DecayPolicy, config?: MemoryConfig, options?: {
    minPartition?: number;
}): {
    partitions: string[] | null;
    results: readonly RecallResult[];
};
/** 衰减强度落到表达档；`0 < R < 0.1` 是独立的一档，不能当成"已经忘了"。 */
export type StrengthBand = 'clear' | 'recalled' | 'faded' | 'trace' | 'gone';
export declare function strengthBand(strength: number): StrengthBand;
/** 召回结果转命中记录；没有标签命中即摘要命中，不伪装成 exact。 */
export declare function hitFromRecall(result: RecallResult, session: string, injectedAt: UtcInstant, clue?: Hit['clue']): Hit;
