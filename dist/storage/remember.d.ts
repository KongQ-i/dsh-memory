import type { MemoryConfig } from '../config.js';
import type { Candidate, UtcInstant } from '../contracts.js';
export interface RememberOptions {
    readonly now: UtcInstant;
    readonly runId: string;
    readonly session?: string;
    readonly config?: MemoryConfig;
}
export interface RememberOutcome {
    readonly kind: 'created' | 'updated' | 'duplicate' | 'deferred' | 'rejected';
    readonly id: string | null;
    /** `rejected` 时为原因：目前只有待重试队列已满（旧队列原样保留、新候选未入队）。 */
    readonly reason?: 'pending_full';
}
export declare function rememberCandidate(root: string, candidate: Candidate, options: RememberOptions): Promise<RememberOutcome>;
