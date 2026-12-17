import type { PendingEntry, PendingStatus, UtcInstant } from '../contracts.js';
export declare function recoverPending(entry: PendingEntry, activeRunId: string): PendingEntry;
export declare function isPendingStale(entry: PendingEntry, now: UtcInstant, staleDays: number): boolean;
export declare function transitionPending(entry: PendingEntry, next: PendingStatus, runId: string): PendingEntry;
