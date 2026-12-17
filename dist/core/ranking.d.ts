import type { MemoryConfig } from '../config.js';
import type { IndexEntry, RecallResult, UtcInstant } from '../contracts.js';
import type { DecayPolicy } from './decay.js';
/** 一段历史查询：原始文本 + 相对权重（0..1；当前消息固定为 1）。 */
export interface RecallHistoryItem {
    readonly text: string;
    readonly weight?: number;
}
/** 统一查询输入：当前真实用户文本（单串或多段），以及可选的近轮真实历史（旧→新）。 */
export interface RecallTextQuery {
    readonly current: string | readonly string[];
    readonly history?: readonly (string | RecallHistoryItem)[];
}
export type RecallQueryInput = string | RecallTextQuery;
export interface SelectRecallOptions {
    /** MMR 多样性系数，默认 0.35；0 = 纯相关性顺序。 */
    readonly lambda?: number;
    /** 只产出前 N 条最终结果（惰性前缀；省略返回全部）。 */
    readonly limit?: number;
    /** 只在相关性前 N 条内做多样性重排，默认 120；0 关闭多样性。 */
    readonly poolSize?: number;
}
export interface RankRecallByTokensOptions {
    /** 原始查询文本（用于多词标签短语 exact 与时间提示的独立词/引号判定）。 */
    readonly text?: string;
}
/** 多样性只在相关性前 N 条内重排，避免大候选集上无界 O(n²) 相似度计算。 */
export declare const DEFAULT_DIVERSITY_POOL = 120;
/**
 * 统一纯相关性排序（不做 MMR）：全库 IDF 加权标签/摘要覆盖率 + 短语 exact + 当前/历史分级
 * + 时间软因子。只返回已过线的候选；时间系数可能让最终 score 低于 recall_threshold。
 */
export declare function rankRecall(entries: readonly IndexEntry[], query: RecallQueryInput, now: UtcInstant, decay?: DecayPolicy, config?: MemoryConfig): readonly RecallResult[];
/**
 * 旧 `RecallQuery` / `tokens` 形态的兼容入口：纯相关性（无 MMR），其余与 `rankRecall` 相同。
 * 传入 `options.text` 时支持多词标签短语 exact 与基于原文的时间提示判定。
 */
export declare function rankRecallByTokens(entries: readonly IndexEntry[], tokens: readonly string[], now: UtcInstant, decay?: DecayPolicy, config?: MemoryConfig, options?: RankRecallByTokensOptions): readonly RecallResult[];
/**
 * 最终共享入口的惰性版本（先算完整相关性与资格一次，再按需产出 MMR 前缀）。
 * 自动注入按行数/token 预算提前停止时不会继续做后续相似度比较。
 */
export declare function iterateSelectRecall(entries: readonly IndexEntry[], query: RecallQueryInput, now: UtcInstant, decay?: DecayPolicy, config?: MemoryConfig, options?: SelectRecallOptions): Generator<RecallResult, void, undefined>;
/**
 * 自动注入与手工 `memory_recall` 共用的最终入口：
 * `rankRecall`（相关性 + 资格 + 时间软分）→ 仅在已合格集合内做 IDF 感知 MMR → 最终顺序。
 * 返回全部候选（不截断）；调用方 slice / 按预算取前缀。默认 λ=0.35，poolSize=120。
 */
export declare function selectRecall(entries: readonly IndexEntry[], query: RecallQueryInput, now: UtcInstant, decay?: DecayPolicy, config?: MemoryConfig, options?: SelectRecallOptions): RecallResult[];
