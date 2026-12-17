export type UtcInstant = string;
export type Confidence = '高' | '中' | '低';
/**
 * 命中类型。`summary` 只用于"没有标签命中、仅摘要命中"的情况，
 * 不伪装成 exact，也不与 assoc 混用（2026-11-20 用户确认）。
 */
export type MatchKind = 'exact' | 'prefix' | 'assoc' | 'summary';
export type Zone = 'hot' | 'faded';
export interface MemoryBody {
    readonly id: string;
    readonly key: string;
    readonly value: string;
    readonly reason: string;
    readonly tags: readonly string[];
    readonly summary: string;
    readonly eventAt: string | null;
    readonly observedAt: UtcInstant;
    readonly updatedAt: UtcInstant;
}
/**
 * 正文行：v6 §5.2 的正文格式没有摘要列。摘要由归档从正文生成后写入 INDEX，
 * 反向不可写；因此正文编解码不使用 MemoryBody 的 summary，也不伪造空摘要。
 */
export type BodyLine = Omit<MemoryBody, 'summary'>;
export interface IndexEntry {
    readonly id: string;
    readonly file: string;
    readonly zone: Zone;
    readonly tags: readonly string[];
    readonly lastReinforcedAt: UtcInstant;
    readonly rep: number;
    readonly confidence: Confidence;
    readonly pin: boolean;
    readonly fadeCandidateAt: UtcInstant | null;
    readonly fadedAt: UtcInstant | null;
    readonly createdAt: UtcInstant;
    readonly topic: string;
    readonly summary: string;
}
export interface Candidate {
    readonly key: string;
    readonly value: string;
    readonly reason: string;
    readonly tags: readonly string[];
    readonly confidence: Confidence;
    readonly pin: boolean;
    readonly event_at: string | null;
}
export interface Hit {
    readonly session: string;
    readonly id: string;
    readonly injectedAt: UtcInstant;
    readonly match: MatchKind;
    readonly score: number;
    readonly clue: 'strong' | 'normal';
    readonly stage: 'injected' | 'confirmed';
}
export interface HourlyReinforcement {
    readonly id: string;
    readonly increment: number;
    readonly lastHitAt: UtcInstant;
    readonly strong: boolean;
}
export type PendingStatus = {
    readonly kind: 'queued';
} | {
    readonly kind: 'processing';
    readonly runId: string;
} | {
    readonly kind: 'consumed';
} | {
    readonly kind: 'stale';
};
export interface PendingEntry {
    readonly candidate: Candidate;
    readonly status: PendingStatus;
    readonly queuedAt: UtcInstant;
    readonly session: string;
    readonly runId: string;
}
export interface RecallEvidence {
    readonly match: MatchKind | null;
    readonly summaryWordHits: number;
}
export interface RecallResult {
    readonly id: string;
    readonly topic: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly strength: number;
    readonly match: MatchKind | null;
    readonly score: number;
}
export type TransitionKind = 'candidate' | 'clear-candidate' | 'fade' | 'revive' | 'trash' | 'pin' | 'crowded';
export interface StateTransition {
    readonly id: string;
    readonly kind: TransitionKind;
    readonly before: IndexEntry;
    readonly after: IndexEntry | null;
}
