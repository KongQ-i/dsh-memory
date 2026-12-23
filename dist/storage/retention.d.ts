import type { MemoryConfig } from '../config.js';
import type { UtcInstant } from '../contracts.js';
export interface RetentionRemoved {
    readonly backups: number;
    readonly shards: number;
    readonly journals: number;
    /** 满 trash_days 被永久清除的回收站条目数（逐条写 trash-purged 审计）。 */
    readonly trash: number;
    /** 旧版遗留/非受管 trash/ 条目（非 trash.json）按 mtime 超保留期清理的数量。 */
    readonly trashLegacy: number;
    /** 超过保留期的坏分片隔离件（含 .reason.json 侧车）。 */
    readonly quarantine: number;
    /** 超过保留期仍未消费的孤儿/迟到命中分片（删除前写审计）。 */
    readonly expiredShards: number;
    /** 超过保留期的事件回执条目。 */
    readonly receipts: number;
}
export declare function pruneRetention(root: string, config: MemoryConfig, now: UtcInstant): Promise<RetentionRemoved>;
