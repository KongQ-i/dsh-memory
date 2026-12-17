import type { MemoryConfig } from '../config.js';
import type { HourlyReinforcement, IndexEntry, StateTransition, UtcInstant } from '../contracts.js';
import { type DecayPolicy } from './decay.js';
import { type TransitionGuard } from './transition-guard.js';
export interface HourPlan {
    readonly entries: readonly IndexEntry[];
    readonly transitions: readonly StateTransition[];
    readonly unknownHitIds: readonly string[];
    readonly warning: string | null;
    readonly hotRows: number;
    readonly admissionPaused: boolean;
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
