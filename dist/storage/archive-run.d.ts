import type { MemoryConfig } from '../config.js';
import type { Candidate, UtcInstant } from '../contracts.js';
import type { ArchiveCounts, HourlyArchive } from '../core/archive.js';
export interface ArchiveRunOptions {
    /** 省略时按 now 归一到 UTC 整点。 */
    readonly hour?: UtcInstant;
    readonly now: UtcInstant;
    /** 省略视为时钟稳定；false 时只写告警报告，不消费命中、不推进 cursor。 */
    readonly clockStable?: boolean;
    readonly runId?: string;
    readonly session?: string;
    readonly candidates?: readonly Candidate[];
    readonly counts?: Partial<ArchiveCounts>;
    readonly config?: MemoryConfig;
    /**
     * true 时本轮只提交归档，不执行保留期清理（补跑中间小时用：避免按墙钟/mtime
     * 提前删掉尚未轮到消费的有效命中分片）。补跑水线追平后的最后一轮省略或传 false。
     */
    readonly deferRetention?: boolean;
}
export interface ArchiveOutcome {
    readonly archive: HourlyArchive;
    readonly consumedSessions: readonly string[];
    readonly written: number;
    readonly skipped: number;
    /** 本轮从 pending 队列成功消费并重放的条数。 */
    readonly consumedPending: number;
    /** 过期/已标记 stale 而被丢弃的队列条数。 */
    readonly droppedStale: number;
    /** 因 max_pending_rows 已满被拒绝入队的新候选条数（旧队列保留；写进 reconcile.log 与返回值）。 */
    readonly rejectedOverflow: number;
    /** 本轮实际消费（移入 consumed）的命中分片键 `${session}/${hour}`，含迟到归并与补搬移。 */
    readonly consumedShards: readonly string[];
    /** 本轮隔离的坏分片键；隔离失败的不在内（它们留在原地等下次重试）。 */
    readonly quarantinedShards: readonly string[];
    /** 本轮按保留期清理掉的历史文件数。时钟告警分支提前返回，不产生该字段。 */
    readonly pruned?: {
        backups: number;
        shards: number;
        journals: number;
        trash: number;
    };
}
export declare function listHitSessions(root: string): Promise<readonly string[]>;
export declare function runHourlyArchive(root: string, options: ArchiveRunOptions): Promise<ArchiveOutcome>;
