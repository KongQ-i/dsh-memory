import type { UtcInstant } from '../contracts.js';
export declare const USAGE_RELATIVE_DIR = ".runtime/usage";
export declare const USAGE_RECORD_VERSION = 1;
/** 单次回执最多记录的 id 数。 */
export declare const MAX_USAGE_IDS = 32;
export type UsageSource = 'receipt' | 'user-confirm' | 'local-answer';
export interface UsageRecord {
    readonly v: number;
    readonly session: string;
    readonly at: UtcInstant;
    readonly source: UsageSource;
    readonly ids: readonly string[];
    readonly evidence?: readonly string[];
    readonly turnId?: string;
    readonly dedupeKey?: string;
    readonly recallInjectedAt?: UtcInstant;
}
export interface UsedMemoryAggregate {
    readonly id: string;
    readonly count: number;
    readonly lastUsedAt: UtcInstant;
    readonly sources: readonly UsageSource[];
    readonly sessions: readonly string[];
}
export interface RecordUsageInput {
    readonly root: string;
    readonly sessionId: string;
    readonly ids: readonly string[];
    readonly source: UsageSource;
    readonly turnId?: string;
    readonly evidence?: readonly string[];
    /** 同一逻辑事件的幂等键；相同 source+dedupeKey 已存在则跳过。 */
    readonly dedupeKey?: string;
    readonly recallInjectedAt?: UtcInstant;
    readonly at?: UtcInstant;
    readonly nowMs?: () => number;
}
export interface UsageWriteResult {
    readonly recorded: number;
    readonly ids: readonly string[];
    readonly duplicate: boolean;
    readonly file: string;
    readonly at: string;
}
export interface ReadUsageOptions {
    readonly since?: UtcInstant | number;
    readonly until?: UtcInstant | number;
    readonly ids?: readonly string[];
    /** 只保留最近 N 条（按时间倒序取再正序返回）；省略=全部。 */
    readonly limit?: number;
}
/** 读取全部/范围内的使用记录（旧→新）。 */
export declare function readUsageRecords(root: string, options?: ReadUsageOptions): Promise<UsageRecord[]>;
/**
 * 追加一条使用记录。ids 非法/为空返回 recorded=0；提供 dedupeKey 时先查重（同 source+dedupeKey）。
 * 写失败向上抛出（调用方自行决定是否吞掉；harness 的自动归因路径会吞掉，不影响对话）。
 */
export declare function recordMemoryUsage(input: RecordUsageInput): Promise<UsageWriteResult>;
/** memory_use 回执便捷入口：同一轮相同 id 集合幂等。 */
export declare function recordUseReceipt(root: string, input: {
    readonly sessionId: string;
    readonly ids: readonly string[];
    readonly turnId?: string;
    readonly at?: UtcInstant;
    readonly nowMs?: () => number;
}): Promise<UsageWriteResult>;
/** 用户明确确认某条记忆被采用：也算确认使用。 */
export declare function recordUserConfirmedUse(root: string, input: {
    readonly sessionId: string;
    readonly ids: readonly string[];
    readonly turnId?: string;
    readonly at?: UtcInstant;
    readonly nowMs?: () => number;
}): Promise<UsageWriteResult>;
/** 按 id 聚合：确认使用次数、最近使用时间、来源、会话（安全短哈希）。 */
export declare function aggregateUsage(records: readonly UsageRecord[]): ReadonlyMap<string, UsedMemoryAggregate>;
/** 归档/强化接线：取时间窗内确认使用过的 id → 聚合结果。 */
export declare function collectUsedUsage(root: string, range?: {
    readonly since?: UtcInstant | number;
    readonly until?: UtcInstant | number;
}): Promise<ReadonlyMap<string, UsedMemoryAggregate>>;
export interface InjectedMemoryHint {
    readonly id: string;
    readonly topic: string;
    readonly summary: string;
    readonly tags?: readonly string[];
}
export interface AnswerAttribution {
    readonly ids: readonly string[];
    readonly evidence: Readonly<Record<string, readonly string[]>>;
    readonly reason: string;
}
/**
 * 保守归因：只有回答明确复现了某条注入记忆**独有**（不被其它注入条共享）的实体/关键词
 * 才记为已使用。拿不准不归因：
 * - 回答过短（<12 字符）、含不确定/否认措辞、或整体是反问（含 ?/？）→ 不归因；
 * - 必须命中完整主题短语（强证据）或 ≥2 个互不相同的独有区分词；
 * - 多个注入条目共享的词不算任何一条的独有证据。
 */
export declare function detectUsedMemoryIds(input: {
    readonly answer: string;
    readonly injected: readonly InjectedMemoryHint[];
}): AnswerAttribution;
export interface PreviousRecallExchange {
    readonly hints: readonly InjectedMemoryHint[];
    readonly answer: string;
    readonly injectedAt: string | null;
    readonly turnKey: string;
}
/** 解析注入的回忆文本（兼容 2.5 旧格式 summary 与 2.6 紧凑卡 gist/deepRead）。 */
export declare function parseInjectedMemoryHints(text: string): InjectedMemoryHint[];
/**
 * 从真实会话消息（deriveMessages 原始列表）中找上一轮「记忆注入 → 助手真实回答」：
 * - 取最后一条 `role=user, source.kind='dsh-memory-recall'`；
 * - 它的回答 = 其后直到下一条真实用户消息/下一次注入前的所有 assistant(model) 纯文本；
 * - 还没回答（空回答）返回 null。
 */
export declare function extractPreviousRecallExchange(messages: readonly unknown[]): PreviousRecallExchange | null;
export interface DetectedUsageInput {
    readonly sessionId: string;
    readonly ids: readonly string[];
    readonly evidence: Readonly<Record<string, readonly string[]>>;
    readonly turnKey: string;
    readonly recallInjectedAt?: string | null;
    readonly at?: UtcInstant;
    readonly nowMs?: () => number;
}
/** 记录本地保守归因结果（source=local-answer；按 turnKey 幂等，重复 pre-step 不重复记）。 */
export declare function recordDetectedAnswerUsage(root: string, detected: DetectedUsageInput): Promise<UsageWriteResult>;
