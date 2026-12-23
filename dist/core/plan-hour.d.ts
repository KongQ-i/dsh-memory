import type { MemoryConfig } from '../config.js';
import type { HourlyReinforcement, IndexEntry, StateTransition, UtcInstant } from '../contracts.js';
import { type DecayPolicy } from './decay.js';
import { type TransitionGuard } from './transition-guard.js';
/** 条目离开活跃库进入回收站的原因。 */
export type TrashReason = 'natural' | 'capacity' | 'faded-trim' | 'reclaim' | 'consolidated';
export interface TrashDisposition {
    readonly reason: TrashReason;
    /** 细分原因：over-total / full-buffer / over-faded-limit。 */
    readonly detail?: string;
}
export interface HourPlan {
    readonly entries: readonly IndexEntry[];
    readonly transitions: readonly StateTransition[];
    readonly unknownHitIds: readonly string[];
    readonly warning: string | null;
    readonly hotRows: number;
    readonly admissionPaused: boolean;
    /** 被移入回收站的条目 id → 原因（供归档层写入回收站与审计）。 */
    readonly trashReasons: ReadonlyMap<string, TrashDisposition>;
}
export declare function planHour(input: {
    readonly entries: readonly IndexEntry[];
    readonly hits: ReadonlyMap<string, HourlyReinforcement>;
    readonly now: UtcInstant;
    readonly clockStable: boolean;
    readonly decay?: DecayPolicy;
    readonly guard?: TransitionGuard;
    readonly config?: MemoryConfig;
}): HourPlan;
