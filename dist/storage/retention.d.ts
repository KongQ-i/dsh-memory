import type { MemoryConfig } from '../config.js';
import type { UtcInstant } from '../contracts.js';
export interface RetentionRemoved {
    readonly backups: number;
    readonly shards: number;
    readonly journals: number;
    readonly trash: number;
    /** 超过保留期的坏分片隔离件（含 .reason.json 侧车）。 */
    readonly quarantine: number;
    /** 超过保留期仍未消费的孤儿/迟到命中分片（删除前写审计）。 */
    readonly expiredShards: number;
    /** 超过保留期的事件回执条目。 */
    readonly receipts: number;
}
export declare function pruneRetention(root: string, config: MemoryConfig, now: UtcInstant): Promise<RetentionRemoved>;
