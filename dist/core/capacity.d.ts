import type { MemoryConfig } from '../config.js';
import type { IndexEntry, StateTransition, UtcInstant } from '../contracts.js';
import type { DecayPolicy } from './decay.js';
import type { TransitionGuard } from './transition-guard.js';
export interface CapacityPlan {
    readonly entries: readonly IndexEntry[];
    readonly transitions: readonly StateTransition[];
    readonly hotRows: number;
    readonly admissionPaused: boolean;
    readonly warning: string | null;
}
/**
 * 容量/冷区回收共享的单轮删除预算：`max(20, ceil(5% × memory_max_entries))`。
 *
 * 总量回收与冷区回收（含满库缓冲）合计不得超过这个数，避免同一轮被两条通道各删一遍。
 */
export declare function maxTrashPerRound(config: MemoryConfig): number;
/**
 * 热区拥挤：hot 条数超过 index_max_rows 时，把最弱的一批降级到冷区。
 *
 * 注意移冷不减少总条数——总容量由 proposeCapacityTrash / proposeFadedTrim 负责。
 * 单条本轮移冷/降级总数还会被 transition-guard 的 fade 熔断按额度分批执行。
 */
export declare function proposeCrowdedTransitions(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly decay: DecayPolicy;
    readonly config: MemoryConfig;
}): readonly StateTransition[];
/**
 * 总容量超限：INDEX 条数超过 memory_max_entries 时回收最弱的一批。
 *
 * 删除顺序刻意保守——先冷区（已经被判定为不值得常驻），再热区；同区内按衰减强度升序，
 * 置顶与保护期内的条目一律不动。实际删除量受 `budget`（与冷区回收共享的单轮预算）约束；
 * 容量回收不经过 transition-guard 的自然删除熔断。
 */
export declare function proposeCapacityTrash(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly decay: DecayPolicy;
    readonly config: MemoryConfig;
    readonly budget?: number;
    /** 已排入自然删除顺延队列的条目：交给自然熔断分批处理，容量通道本轮不重复回收。 */
    readonly excludeIds?: ReadonlySet<string>;
}): readonly StateTransition[];
/**
 * 冷区回收：faded 条数超过 faded_max_lines，或库恰好顶到总容量上限时回收最弱的冷条目。
 *
 * - 冷区超上限：删到 faded_max_lines 为止。
 * - 满库临界（entries.length >= memory_max_entries）：按容量约 5% 腾出可写缓冲
 *   `max(1, ceil(5% × memory_max_entries))` 条（受单轮预算限制），让 admissionPaused=false。
 *   只动未置顶、过保护期的冷区条目；全置顶/全保护期时一条不删，如实保持暂停。
 *
 * 置顶与保护期内一律不动；与总容量回收共享调用方传入的 `budget`（剩余额度）。
 */
export declare function proposeFadedTrim(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly decay: DecayPolicy;
    readonly config: MemoryConfig;
    readonly budget?: number;
    /** 本轮已有其它流转（或已排入自然删除顺延）的条目不再被冷区回收重复处理。 */
    readonly excludeIds?: ReadonlySet<string>;
}): readonly StateTransition[];
/** 容量三路提案（拥挤降级 → 总量回收 → 冷区/满库回收）顺序执行并共享单轮删除预算。 */
export declare function proposeCapacityTransitions(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly decay: DecayPolicy;
    readonly config: MemoryConfig;
}): readonly StateTransition[];
export declare function planCapacity(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly clockStable: boolean;
    readonly decay?: DecayPolicy;
    readonly guard?: TransitionGuard;
    readonly config?: MemoryConfig;
}): CapacityPlan;
