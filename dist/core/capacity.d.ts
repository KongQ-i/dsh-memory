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
 * 热区拥挤：hot 条数超过 index_max_rows 时，把最弱的一批降级到冷区。
 *
 * 注意移冷不减少总条数——总容量由 proposeCapacityTrash 负责。
 */
export declare function proposeCrowdedTransitions(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly decay: DecayPolicy;
    readonly config: MemoryConfig;
}): readonly StateTransition[];
/**
 * 总容量超限：INDEX 条数超过 memory_max_entries 时删除最弱的一批。
 *
 * 这是唯一能真正压住总条数的通道：移冷只是换个区，条目还在。
 * 删除顺序刻意保守——先冷区（已经被判定为不值得常驻），再热区；
 * 同区内按衰减强度升序，置顶与保护期内的条目一律不动。
 * 每轮删多少由调用方按超限量给，实际删除量还会被 transition-guard 的 trash 熔断再压一次。
 */
export declare function proposeCapacityTrash(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly decay: DecayPolicy;
    readonly config: MemoryConfig;
}): readonly StateTransition[];
/** 两路容量提案合并后统一过熔断。 */
export declare function proposeCapacityTransitions(input: {
    readonly entries: readonly IndexEntry[];
    readonly now: UtcInstant;
    readonly decay: DecayPolicy;
    readonly config: MemoryConfig;
}): readonly StateTransition[];
/**
 * 冷区上限：faded 条数超过 faded_max_lines 时回收最弱的一批。
 *
 * 总容量回收只在**超过** memory_max_entries 时才动手（删到上限以下等于无故丢数据），
 * 所以库正好停在上限时既进不来也删不掉——需要另一条出口。冷区本来就是
 * 「已经被判定为不值得常驻」的那批（见 proposeCapacityTrash 注释），给它一个上限
 * 等于让最老的记忆自然淘汰：库越满，冷区越先被压回去，新记忆才有位置。
 *
 * 与总容量删除同口径：置顶与保护期内的一律不动。
 */
export declare function proposeFadedTrim(input: {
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
