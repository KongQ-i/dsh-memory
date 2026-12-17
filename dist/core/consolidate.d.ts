/**
 * 记忆去重整合：找出「说的是同一件事」的条目，合并成一条。
 *
 * 纯函数，不做 I/O，不生成任何新文本——合并只做取舍（保留哪条的正文、合并标签），
 * 因为确定性核心不能编造内容。真正写盘在 `storage/consolidate-run.js`。
 *
 * 相似度用 IDF 加权余弦：中文按二元组切，英文按 3 字母以上的词切。
 * 纯 bigram 会在「记忆插件」和「记忆范围」这类词上互通太宽，IDF 能压下去。
 */
import type { IndexEntry } from '../contracts.js';
export type TokenSet = ReadonlySet<string>;
/** 中文二元组 + 英文单词。与面板星图连线的分词口径保持一致。 */
export declare function similarityTokens(value: unknown): Set<string>;
export interface MergePlan {
    readonly survivor: IndexEntry;
    readonly merged: {
        readonly id: string;
        readonly topic: string;
        readonly summary: string;
        readonly tags: readonly string[];
        readonly value: string;
        readonly reason: string;
    };
    readonly removed: readonly string[];
}
/**
 * 把一个簇合成一条。
 *
 * - 幸存者取「信息量最大」的：先看置顶，再看强化次数，最后看更新时间。
 * - 主题沿用幸存者的（不新造名字）；摘要取最长，正文取真实正文最长那条（不拿摘要冒充正文）。
 * - 标签取并集；若不足 3 个，用幸存者的标签补足（写入契约要求 3–6 个）。
 * - 强度不累加：rep 保持幸存者自己的值，避免凭空「强化」这些记忆。
 */
export declare function mergeCluster(cluster: readonly IndexEntry[]): MergePlan;
export interface ConsolidationMerge extends MergePlan {
    readonly score: number;
}
export interface ConsolidationPlan {
    readonly clusters: readonly (readonly IndexEntry[])[];
    readonly merges: readonly ConsolidationMerge[];
    readonly similarityScanned: number;
}
/**
 * 找相似簇。
 *
 * 用并查集把「相似度 ≥ threshold」的条目连成连通分量，再在每个分量内部按
 * **全连接**要求贪心拆成更小的簇（见 splitIntoCliques）：并查集的传递闭包会把
 * A~B、B~C 拉成一个分量，哪怕 A~C 远低于阈值，那样合并会吞掉 C 独有的主题。
 *
 * 保护：置顶条目**不会被移除**（它们只会当幸存者），
 * 这样用户显式钉住的那条不会因为相似度算法而消失。
 */
export declare function planConsolidation(input: {
    readonly entries: readonly IndexEntry[];
    readonly threshold?: number;
    readonly maxMerges?: number;
}): ConsolidationPlan;
