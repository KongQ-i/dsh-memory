import type { MemoryConfig } from '../config.js';
import type { BodyLine, Candidate, IndexEntry, PendingEntry, UtcInstant } from '../contracts.js';
import type { ArchiveCounts } from '../core/archive.js';
import type { ClassifiedCandidate } from '../core/classify.js';
import type { PreparedTransaction } from '../core/journal.js';
export interface AdmitOptions {
    readonly hour: UtcInstant;
    readonly now: UtcInstant;
    readonly runId: string;
    readonly candidates: readonly Candidate[];
    readonly session?: string;
    readonly idFor?: (candidate: Candidate) => string;
    /** 热区已满时暂停新增：全部候选写入 pending，不再落盘。 */
    readonly paused?: boolean;
    /** 持久化的本小时/本日已新增条数。 */
    readonly usage?: {
        hour: number;
        day: number;
    };
    /**
     * 本轮尝试重放的原队列行。若某个候选再次被 deferred，
     * 沿用它原来的 queuedAt / session / runId，避免每次重试都把过期计时和归属重置。
     */
    readonly retryRows?: readonly PendingEntry[];
    /** 归档阶段真正删除的条目 id（trash）：正文行必须一并删除。 */
    readonly removals?: ReadonlySet<string>;
    /** 归档阶段搬家的条目 id → 目标正文文件（移冷时 facts.md → faded.md）。 */
    readonly moves?: ReadonlyMap<string, string>;
    readonly config?: MemoryConfig;
}
export interface AdmitPlan {
    readonly transaction: PreparedTransaction;
    /** 准入后的 INDEX 状态，供后续衰减计划接着算。 */
    readonly entries: readonly IndexEntry[];
    readonly counts: Pick<ArchiveCounts, 'created' | 'updated' | 'conflicted'>;
    /** 本轮真正进入待重试队列（含重放后再次 deferred 的旧行）的候选。 */
    readonly deferred: readonly ClassifiedCandidate[];
    /** 因 max_pending_rows 已满而被拒绝入队的新候选：旧队列原样保留，调用方必须告知。 */
    readonly rejectedPending: readonly ClassifiedCandidate[];
    readonly duplicated: number;
    /** 本轮新建条目的 id（按处理顺序）。 */
    readonly createdIds: readonly string[];
    /** 本轮被更新的既有条目 id（按处理顺序），供调用方返回真实 id。 */
    readonly updatedIds: readonly string[];
    /** 本轮更新/新增后的正文行映射，归档搬移时必须用它取新正文。 */
    readonly bodiesById: ReadonlyMap<string, BodyLine>;
}
/**
 * 按条目所在文件重写正文：支持替换、新增、删除，以及把条目搬到另一个文件。
 *
 * `moves` 把 id 映射到目标文件：移冷（hot → faded）时正文行必须真的搬过去，
 * 之前只改 INDEX 的「区」，正文永远留在 facts.md，冷区文件列指向不存在的 faded.md。
 * `bodyById` 提供搬家所需的原始正文行。
 */
export declare function applyBodyChanges(before: Readonly<Record<string, string | null>>, fileOf: ReadonlyMap<string, string>, replacements: ReadonlyMap<string, BodyLine>, additions: readonly BodyLine[], removals: ReadonlySet<string>, moves: ReadonlyMap<string, string>, bodyById?: ReadonlyMap<string, BodyLine>): Record<string, string | null>;
export declare function planAdmit(input: {
    readonly entries: readonly IndexEntry[];
    readonly indexText: string | null;
    readonly bodies: readonly BodyLine[];
    /** 新版双正文输入；优先于旧版 bodyText。 */
    readonly bodyTexts?: Readonly<Record<string, string | null>>;
    readonly fileOf?: ReadonlyMap<string, string>;
    /** 兼容旧调用方：只有 facts.md 的正文文本。 */
    readonly bodyText?: string | null;
    readonly pending: readonly PendingEntry[];
    readonly pendingText: string | null;
    readonly reconcileText: string | null;
}, options: AdmitOptions): AdmitPlan;
