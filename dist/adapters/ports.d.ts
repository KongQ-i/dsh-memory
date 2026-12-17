import type { Hit, IndexEntry, MemoryBody, UtcInstant } from '../contracts.js';
import type { PreparedTransaction } from '../core/journal.js';
import type { ClockSample } from '../core/time.js';
export interface CandidateExtractor {
    extract(minimizedTranscript: string): Promise<unknown>;
}
export interface TokenCodec {
    count(text: string): number;
    truncate(text: string, maxTokens: number): string;
}
export interface ClockPort {
    sample(): ClockSample;
}
export interface RejectedFinding {
    readonly rule: string;
    readonly location: string;
    readonly sha256_16: string;
    readonly masked: string;
}
export interface ContentScanner {
    scan(content: string, location: string): Promise<readonly RejectedFinding[]>;
}
export interface TransactionRecoveryRecord {
    readonly transaction: PreparedTransaction;
    readonly committed: boolean;
}
export interface TransactionStore {
    withExclusiveLock<T>(work: () => Promise<T>): Promise<T>;
    listRecoveryRecords(): Promise<readonly TransactionRecoveryRecord[]>;
    writePreparedAndSync(transaction: PreparedTransaction): Promise<void>;
    appendAppliedAndSync(runId: string, sequence: number): Promise<void>;
    writeDoneAndSync(runId: string): Promise<void>;
    readCursor(): Promise<UtcInstant | null>;
    advanceCursorAtomically(hour: UtcInstant): Promise<void>;
    readTarget(relativePath: string): Promise<string | null>;
    replaceTargetAtomicallyAndSync(relativePath: string, content: string | null): Promise<void>;
}
export interface MemoryRepository {
    readIndex(): Promise<readonly IndexEntry[]>;
    readEntry(id: string): Promise<MemoryBody | null>;
    appendHit(hit: Hit): Promise<void>;
}
export interface DetailReadBudget {
    readonly maxEntries: number;
    readonly maxTokens: number;
}
export interface ForgetRecord {
    readonly session: string;
    readonly scope: string;
    readonly level: '主题' | '细节';
    readonly material: '无' | '概要' | '全文';
    readonly topScore: number;
}
export interface MemoryTools {
    memory_read_entry(id: string, budget: DetailReadBudget): Promise<string | null>;
    memory_record_hit(hit: Hit): Promise<void>;
    memory_record_forget(record: ForgetRecord): Promise<void>;
}
