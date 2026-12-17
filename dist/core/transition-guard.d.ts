import type { MemoryConfig } from '../config.js';
import type { IndexEntry, StateTransition } from '../contracts.js';
export type TransitionAuthorization = {
    readonly allowed: true;
} | {
    readonly allowed: false;
    readonly reason: string;
};
export interface TransitionGuard {
    authorize(entries: readonly IndexEntry[], transitions: readonly StateTransition[]): {
        readonly fade: TransitionAuthorization;
        readonly trash: TransitionAuthorization;
    };
}
export declare function createTransitionGuard(input?: MemoryConfig): TransitionGuard;
export declare function guardTransitions(entries: readonly IndexEntry[], transitions: readonly StateTransition[], guard: TransitionGuard): {
    readonly transitions: readonly StateTransition[];
    readonly warning: string | null;
};
