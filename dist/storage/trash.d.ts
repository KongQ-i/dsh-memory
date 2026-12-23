import type { MemoryConfig } from '../config.js';
import type { BodyLine, IndexEntry, UtcInstant, Zone } from '../contracts.js';
import type { TrashReason } from '../core/plan-hour.js';
export type { TrashReason } from '../core/plan-hour.js';
export declare const TRASH_DIR = "trash";
export declare const TRASH_STORE = "trash/trash.json";
/** 一条完整可恢复的回收项。 */
export interface TrashEntry {
    readonly id: string;
    readonly topic: string;
    /** 移出活跃库时的完整 INDEX 元数据（id / 文件 / 区 / tags / rep / pin / 摘要 / 时间等）。 */
    readonly index: IndexEntry;
    /** 移出时的正文（value / reason / tags / key / eventAt / observedAt / updatedAt）；缺失时为 null，恢复会明确失败。 */
    readonly body: BodyLine | null;
    readonly fromZone: Zone;
    readonly trashedAt: UtcInstant;
    readonly reason: TrashReason;
    readonly detail?: string;
    /** 移入回收站时的衰减强度（[0, 1]）。 */
    readonly strength: number;
}
export interface TrashStore {
    readonly version: 1;
    readonly entries: readonly TrashEntry[];
}
export interface TrashEntryInput {
    readonly index: IndexEntry;
    readonly body: BodyLine | null;
    readonly trashedAt: UtcInstant;
    readonly reason: TrashReason;
    readonly detail?: string;
    readonly strength: number;
}
export type TrashErrorCode = 'TRASH_NOT_FOUND' | 'TRASH_INVALID_ID' | 'TRASH_INVALID_NOW' | 'TRASH_CORRUPT' | 'TRASH_ACTIVE_ID_CONFLICT' | 'TRASH_FULL' | 'TRASH_BUSY' | 'TRASH_CONFLICT' | 'TRASH_WRITE_FAILED';
/**
 * 回收站操作的明确错误：`code` 稳定可分支，`id` / `detail` 带诊断信息。
 * 所有错误都发生在任何写入之前，或已由事务回滚，不会留下半状态。
 */
export declare class TrashError extends Error {
    readonly code: TrashErrorCode;
    readonly id: string | null;
    readonly detail: Readonly<Record<string, unknown>>;
    constructor(code: TrashErrorCode, message: string, extra?: {
        readonly id?: string;
        readonly detail?: Readonly<Record<string, unknown>>;
    });
}
export declare function isTrashError(error: unknown): error is TrashError;
/** 严格解析回收站存储；任何损坏都抛 TRASH_CORRUPT，绝不把损坏数据当成空回收站覆盖。 */
export declare function parseTrashStore(text: string): TrashStore;
export declare function serializeTrashStore(store: TrashStore): string;
export declare function emptyTrashStore(): TrashStore;
/**
 * 读取回收站存储（严格）。缺失返回空回收站与 raw=null；损坏抛 TRASH_CORRUPT；
 * `trash/` 或存储文件被换成指向根外的链接时抛 RangeError。
 */
export declare function readTrashStore(root: string): Promise<{
    readonly raw: string | null;
    readonly store: TrashStore;
}>;
/** 在应用带回收站写入的事务前，确保受管的 `trash/` 目录已在根内真实创建。 */
export declare function ensureTrashDir(root: string): Promise<void>;
/** 构造并即时校验一条回收项；坏记录绝不进入回收站。 */
export declare function makeTrashEntry(input: TrashEntryInput): TrashEntry;
/** 追加回收项（同 id 以最新一次移入为准，先移除旧记录再追加，保证回收站 id 唯一）。 */
export declare function appendTrashEntries(store: TrashStore, additions: readonly TrashEntry[]): TrashStore;
/** 从回收站存储里移除指定 id 并返回新存储（不改原对象）。 */
export declare function withoutTrashEntry(store: TrashStore, id: string): TrashStore;
export declare function trashInAuditLine(entry: TrashEntry): string;
export declare function trashRestoredAuditLine(entry: TrashEntry, at: UtcInstant): string;
export declare function trashPurgedAuditLine(entry: TrashEntry, at: UtcInstant, cause: 'manual' | 'expired'): string;
export interface ExpiredTrashResult {
    /** 本次永久清除的条目数。 */
    readonly purged: number;
    /** 清理后仍在回收站里的条目数。 */
    readonly remaining: number;
}
/**
 * 永久清除已满 `trash_days` 的回收条目（逐条写 `trash-purged cause=expired` 审计）。
 *
 * 由 `pruneRetention` 在归档锁内调用（回收站存储更新与审计追加在同一事务里提交，
 * 失败回滚或崩溃重放，不会出现“条目已删但无审计”）。存储损坏时抛 TRASH_CORRUPT，
 * 原数据保持不变。
 */
export declare function purgeExpiredTrash(root: string, config: MemoryConfig, now: UtcInstant): Promise<ExpiredTrashResult>;
export interface TrashListOptions {
    readonly config?: Partial<MemoryConfig> | MemoryConfig;
    readonly now?: UtcInstant;
    /** 默认 50，上限 500。 */
    readonly limit?: number;
    readonly offset?: number;
}
export interface TrashListItem {
    readonly id: string;
    readonly topic: string;
    readonly trashedAt: UtcInstant;
    readonly reason: TrashReason;
    readonly detail?: string;
    readonly fromZone: Zone;
    readonly purgeAfter: UtcInstant;
    readonly strength: number;
    readonly pin: boolean;
    readonly rep: number;
    readonly summary: string;
    readonly tags: readonly string[];
}
export interface TrashListCorrupt {
    readonly position: number;
    readonly id: string | null;
    readonly problem: string;
}
export interface TrashListResult {
    /** 有效回收项总数（未分页）。 */
    readonly total: number;
    readonly limit: number;
    readonly offset: number;
    readonly entries: readonly TrashListItem[];
    /** 损坏到无法解析的条目（严格恢复/清除会明确拒绝，不丢其它数据）。 */
    readonly corrupt: readonly TrashListCorrupt[];
    readonly trashDays: number;
    readonly generatedAt: UtcInstant;
}
/**
 * 只读诊断列表（不持锁，基于原子落盘的存储快照）。最新移入在前。
 * 条目摘要不含正文；`trash/` 被换成越界链接时抛 RangeError；整文件损坏抛 TRASH_CORRUPT。
 */
export declare function listTrash(root: string, options?: TrashListOptions): Promise<TrashListResult>;
export interface TrashMutationOptions {
    readonly config?: Partial<MemoryConfig> | MemoryConfig;
    readonly runId?: string;
    /** 等锁毫秒数，默认 5000（等不到抛 TRASH_BUSY）。 */
    readonly lockWaitMs?: number;
}
export interface TrashRestoreResult {
    readonly ok: true;
    readonly id: string;
    readonly topic: string;
    readonly restoredAt: UtcInstant;
    readonly zone: 'hot';
    readonly file: 'facts.md';
    readonly rep: number;
    readonly rows: number;
    readonly capacity: number;
    readonly remainingTrash: number;
}
export interface TrashPurgeResult {
    readonly ok: true;
    readonly id: string;
    readonly topic: string;
    readonly purgedAt: UtcInstant;
    readonly reason: TrashReason;
    readonly remaining: number;
}
/**
 * 按精确 id 把回收项恢复到热区（`facts.md`）。
 *
 * 语义：
 * - 写回 INDEX 与 `facts.md`、`lastReinforcedAt = now`、清 `fadeCandidateAt` / `fadedAt`，
 *   保留原 topic / 摘要 / 标签 / 正文 / pin / rep / createdAt / confidence；
 * - 活跃库已有同 id（INDEX 或正文孤儿行）→ `TRASH_ACTIVE_ID_CONFLICT`；
 * - 活跃库已满（`entries.length >= memory_max_entries`）→ `TRASH_FULL`，不挤掉其他记忆；
 * - 回收项不存在 → `TRASH_NOT_FOUND`；回收项损坏/缺正文 → `TRASH_CORRUPT`；
 * - 锁忙 → `TRASH_BUSY`；
 * - 写入走同一事务（INDEX + facts.md + 回收站存储 + reconcile 审计），失败自动回滚，
 *   崩溃由下一次 `recoverBeforeWrite` 重放完成；
 * - 审计逐条写 `trash-restored id=… topic=… from=trash to=hot`。
 */
export declare function restoreTrashEntry(root: string, idInput: string, nowInput?: UtcInstant, options?: TrashMutationOptions): Promise<TrashRestoreResult>;
/**
 * 按精确 id 立即永久清除一条回收项（手动操作，不要求满 trash_days，不隐式批量）。
 *
 * 只改回收站存储与 reconcile 审计（同一事务，advanceCursor:false），不碰活跃 INDEX / 正文。
 * 审计逐条写 `trash-purged … cause=manual`。条目不存在 → `TRASH_NOT_FOUND`。
 */
export declare function purgeTrashEntry(root: string, idInput: string, nowInput?: UtcInstant, options?: TrashMutationOptions): Promise<TrashPurgeResult>;
