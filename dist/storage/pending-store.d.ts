import type { PendingEntry } from '../contracts.js';
export declare function readPending(root: string): Promise<readonly PendingEntry[]>;
export declare function renderPending(entries: readonly PendingEntry[]): string;
export declare function writePending(root: string, entries: readonly PendingEntry[]): Promise<void>;
/** 追加一条并保持原有顺序；已存在同 runId + 同候选的行不会被重复写入。 */
export declare function appendPending(root: string, entry: PendingEntry): Promise<boolean>;
/** 可写回队列的条目：queued 与 stale。 */
export declare function queuedOrStale(entries: readonly PendingEntry[]): readonly PendingEntry[];
