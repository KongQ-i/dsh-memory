import type { UtcInstant } from '../contracts.js';
export interface JournalOperation {
    readonly sequence: number;
    readonly phase: 'body' | 'index' | 'pending' | 'report';
    readonly target: string;
    readonly beforeHash: string | null;
    readonly afterHash: string | null;
    readonly payload: string | null;
}
export interface PreparedTransaction {
    readonly runId: string;
    readonly hour: UtcInstant;
    readonly archiveVersion: string;
    readonly operations: readonly JournalOperation[];
}
export type ReplayDecision = {
    readonly kind: 'skip';
} | {
    readonly kind: 'apply';
    readonly operation: JournalOperation;
} | {
    readonly kind: 'reconcile';
    readonly target: string;
};
export declare function hashContent(content: string | null): string | null;
export declare function transactionFileStem(hour: UtcInstant, archiveVersion: string): string;
export declare function decideReplay(operation: JournalOperation, currentContent: string | null): ReplayDecision;
export declare function decideFinalization(committed: boolean, hour: UtcInstant, cursorHour: UtcInstant | null): 'replay' | 'advance-cursor' | 'complete';
