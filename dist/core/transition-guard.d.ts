import type { MemoryConfig } from '../config.js';
import type { IndexEntry, StateTransition } from '../contracts.js';
export type TransitionAuthorization = {
    readonly allowed: true;
} | {
    readonly allowed: false;
    readonly reason: string;
};
/** 单轮熔断上限：移冷/降级与自然删除分开计算，均至少放行 1 条，避免小库永久停摆。 */
export interface FuseLimits {
    readonly fade: number;
    readonly trash: number;
}
/** 某一类熔断的裁剪量：拟处理、本轮实际放行、顺延下轮。 */
export interface FuseTrim {
    readonly limit: number;
    readonly proposed: number;
    readonly applied: number;
    readonly deferred: number;
}
export interface GuardedTransitions {
    readonly transitions: readonly StateTransition[];
    /** 被裁剪时含 `fuse-fade` / `fuse-trash` 与拟/实/顺延数量；未裁剪为 null。 */
    readonly warning: string | null;
    readonly trimmed: {
        readonly fade: FuseTrim | null;
        readonly trash: FuseTrim | null;
    };
}
export interface TransitionGuard {
    authorize(entries: readonly IndexEntry[], transitions: readonly StateTransition[]): {
        readonly fade: TransitionAuthorization;
        readonly trash: TransitionAuthorization;
    };
    /** 本轮允许的移冷/降级与自然删除上限（按当前条目数计算）。缺省时退回整批允许/否决。 */
    limits?(entries: readonly IndexEntry[]): FuseLimits;
}
/**
 * 单轮熔断额度。
 *
 * - 移冷/降级：`max(1, floor(max(fuse_ratio × 热区数, fade_fuse_floor)))`
 * - 自然删除：`max(1, floor(min(fuse_ratio × 冷区数, trash_fuse_cap)))`
 *
 * 超额的候选不再整批否决，而是按稳定顺序留到下轮继续（见 guardTransitions）。
 */
export declare function fuseLimits(entries: readonly IndexEntry[], config: MemoryConfig): FuseLimits;
export declare function createTransitionGuard(input?: MemoryConfig): TransitionGuard;
/**
 * 按额度部分执行破坏性流转。
 *
 * 非破坏性流转（标候选、清候选、复活、置顶回热）原样放行；移冷/降级与自然删除各自
 * 按候选顺序放行到上限，超出部分顺延（调用方下一轮重新评估）。warning 给出可核对数量。
 */
export declare function guardTransitions(entries: readonly IndexEntry[], transitions: readonly StateTransition[], guard: TransitionGuard): GuardedTransitions;
