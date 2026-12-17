import type { MemoryConfig } from '../config.js';
import type { RecallEvidence, RecallResult } from '../contracts.js';
export interface ScoredEvidence {
    readonly raw: number;
    readonly score: number;
    readonly eligible: boolean;
}
export interface DiversifyOptions {
    /** 0 = 纯相关度，1 = 纯多样性；默认 0.35。 */
    readonly lambda?: number;
    /** 最多返回前 N 条（默认返回完整顺序）；供只需前缀的调用方提前停止。 */
    readonly limit?: number;
    /**
     * 相似度加权方式（默认 'uniform' = 旧版等权 Dice，行为逐位不变）：
     * - 'uniform'：每个 token 权重 1。
     * - 'idf'：按候选池文档频率给相似度 token 降权（BM25 风格平滑 IDF）。
     *   「记忆」「插件」这类几乎所有候选都带的通用标签权重趋近 0，不再让高相关条目
     *   因为共享通用标签被互相推开、而低相似度的弱相关条目反而上浮。
     */
    readonly weighting?: 'uniform' | 'idf';
}
/**
 * 贪心 MMR 重排（惰性迭代器）。
 *
 * 每个候选维护「与已选集合的最大相似度」：选入一条时只对剩余候选各算一次
 * dice 并取 max，把原来每轮重算所有已选对的 O(n³) 降到 O(n²)。
 * 候选扫描顺序、严格 `>` 比较与逐对增量更新都和逐轮重算完全一致，
 * 因此贪心顺序、同分 tie-break 以及浮点结果都与旧实现相同。
 *
 * 每次 `next()` 才算出下一条，调用方拿到足够前缀后即可停止，
 * 剩余候选的相似度更新也不会再做。
 *
 * @param results 已按 score 降序（或任意顺序）的召回结果
 * @param options.lambda 0 = 纯相关度（等价于原行为），1 = 纯多样性；默认 0.35
 * @param options.limit 最多产出前 N 条；省略或非有限正数返回完整顺序，<= 0 返回空前缀
 */
export declare function iterateDiversifyRecall(results: readonly RecallResult[], options?: DiversifyOptions): Generator<RecallResult, void, undefined>;
/**
 * 贪心 MMR 重排。默认返回完整顺序（不做截断），由调用方按行数 / token 预算取前 N 条；
 * 只需要前缀时传 `limit`，或直接用 `iterateDiversifyRecall` 按需拉取。
 */
export declare function diversifyRecall(results: readonly RecallResult[], options?: DiversifyOptions): RecallResult[];
export declare function scoreRecall(evidence: RecallEvidence, strength: number, config?: MemoryConfig): ScoredEvidence;
