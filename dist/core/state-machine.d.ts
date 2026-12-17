import type { MemoryConfig } from '../config.js';
import type { IndexEntry, StateTransition, UtcInstant } from '../contracts.js';
export interface TransitionContext {
    readonly now: UtcInstant;
    readonly effectiveAgeHours: number;
    readonly hit: boolean;
    readonly strongHit: boolean;
    readonly clockStable: boolean;
}
export declare function nextTransition(entry: IndexEntry, context: TransitionContext, config?: MemoryConfig): StateTransition | null;
