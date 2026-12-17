/**
 * 正文去重（v6 §7.4 的 compact）。
 *
 * 只合并同一 id 的多条正文，保留首次出现的位置与最后一次出现的内容；
 * **不做任何状态流转**——移冷与删除只能由归档状态机执行。
 */
import type { BodyLine } from '../contracts.js';
export interface DedupeResult {
    readonly kept: readonly BodyLine[];
    readonly removed: readonly BodyLine[];
}
export declare function dedupeBodies(bodies: readonly BodyLine[]): DedupeResult;
/** 同一 key 出现多条时保留最近更新的一条，其余计入 removed。 */
export declare function dedupeByKey(bodies: readonly BodyLine[]): DedupeResult;
