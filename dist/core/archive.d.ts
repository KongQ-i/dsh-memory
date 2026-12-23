import type { MemoryConfig } from '../config.js';
import type { Hit, IndexEntry, StateTransition, UtcInstant } from '../contracts.js';
import type { DecayPolicy } from './decay.js';
import type { TrashDisposition } from './plan-hour.js';
import type { TransitionGuard } from './transition-guard.js';
export interface ArchiveCounts {
    readonly created: number;
    readonly updated: number;
    readonly conflicted: number;
    readonly pendingRows: number;
    readonly gapHours: number;
}
export interface HourlyArchiveInput {
    readonly entries: readonly IndexEntry[];
    readonly hits: readonly Hit[];
    readonly hour: UtcInstant;
    readonly now: UtcInstant;
    readonly clockStable: boolean;
    readonly counts?: Partial<ArchiveCounts>;
    readonly config?: MemoryConfig;
    readonly decay?: DecayPolicy;
    readonly guard?: TransitionGuard;
}
export interface HourlyArchive {
    readonly entries: readonly IndexEntry[];
    readonly reportLine: string;
    readonly counts: ArchiveCounts;
    readonly warning: string | null;
    readonly admissionPaused: boolean;
    readonly unknownHitIds: readonly string[];
    readonly reinforced: number;
    readonly transitionCounts: {
        readonly candidates: number;
        readonly fadedOut: number;
        readonly revived: number;
        readonly trashed: number;
    };
    /** 本轮实际生效的状态流转；归档层据此搬正文（移冷）与删正文（trash）。 */
    readonly transitions: readonly StateTransition[];
    /** 被移入回收站的条目 id → 原因，归档层据此写入回收站与逐条审计。 */
    readonly trashReasons: ReadonlyMap<string, TrashDisposition>;
}
/** 按展示时区格式化整点，带真实偏移（例如 `2026-11-20T18:00:00+08:00`）。 */
export declare function formatArchiveHour(hour: UtcInstant, timeZone: string): string;
export declare function planHourlyArchive(input: HourlyArchiveInput): HourlyArchive;
