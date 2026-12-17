import type { UtcInstant } from '../contracts.js';
export interface LockRecord {
    readonly runId: string;
    readonly pid: number;
    readonly acquiredAt: UtcInstant;
    readonly heartbeatAt: UtcInstant;
    /** 本次持锁的不可复用随机代际令牌（L6：防止同 runId 重试/抢占后的 ABA 误释放）。 */
    readonly token?: string;
}
export interface LockResult {
    readonly ok: boolean;
    readonly reclaimed: boolean;
}
/** 严格大于 ttl 才算过期；恰好等于仍然有效。 */
export declare function isLockStale(record: LockRecord, now: UtcInstant, ttlSeconds: number): boolean;
export declare function touchLock(record: LockRecord, at: UtcInstant): LockRecord;
export declare function parseLockRecord(text: string): LockRecord;
export declare function acquireLock(lockDir: string, record: LockRecord, now: UtcInstant, ttlSeconds: number): Promise<LockResult>;
/** 只有持有者能释放；runId/代际 token 不匹配时保留锁不动。 */
export declare function releaseLock(lockDir: string, runId: string, token?: string): Promise<boolean>;
/**
 * 只有持有者能续期；返回更新后的记录，非持有者得到 null。
 *
 * 写回之前先把自己那份 owner.json 原子地 rename 走再写新记录：
 * 如果锁已被别人抢占，rename 会失败（文件已不是我们的），就不会覆盖新持有者的记录。
 *
 * 同一把锁的并发调用会排队：以前两个心跳同时读到旧记录，先 rename 的那个把 owner.json
 * 挪走后，后一个 rename 失败返回 null——调用方据此误判「锁被抢占」，其实锁还在自己手里。
 */
export declare function heartbeatLock(lockDir: string, runId: string, at: UtcInstant, token?: string): Promise<LockRecord | null>;
/** 当前锁是否仍由 runId 持有。 */
export declare function isHeldBy(lockDir: string, runId: string, token?: string): Promise<boolean>;
export interface WithLockOptions {
    readonly now: UtcInstant;
    readonly ttlSeconds: number;
    readonly heartbeatSeconds?: number;
    /** 锁被占用时最多等待多少毫秒再放弃；省略/0 保持「立即失败」的旧行为。 */
    readonly waitMs?: number;
    /** 等待期间重试间隔毫秒，默认 25ms。 */
    readonly retryMs?: number;
    /** 宿主卸载/取消等待的回调：返回 true 时停止继续抢锁（避免插件已卸载仍在后台重试）。 */
    readonly shouldStop?: () => boolean;
}
export declare const LOCK_BUSY_MESSAGE = "\u5F52\u6863\u9501\u88AB\u5176\u4ED6\u8FDB\u7A0B\u6301\u6709";
export declare function isLockBusyError(error: unknown): boolean;
/**
 * 统一的持锁执行入口：取锁 → 按 heartbeatSeconds 续期 → 执行 → 停心跳 → 释放。
 * 所有写入路径都必须走这里，避免长任务被 TTL 抢占后形成双写。
 *
 * `fn` 收到 `assertHeld()`：长任务在关键写入前复核自己仍持锁，被抢占就立刻中止。
 */
export declare function withArchiveLock<T>(lockDir: string, record: LockRecord, options: WithLockOptions, fn: (assertHeld: () => Promise<void>) => Promise<T>): Promise<T>;
/**
 * 自动任务（每日导入/整合）的互斥域：marker 判重、执行、写回都在同一把命名锁内，
 * 避免两个进程/两次启动同时通过「今天还没跑过」检查而重复执行（M5c）。
 */
export declare function withNamedLock<T>(root: string, name: string, config: {
    readonly lock_ttl_s: number;
    readonly lock_heartbeat_s: number;
}, now: UtcInstant, task: () => Promise<T>, options?: {
    readonly waitMs?: number;
    readonly retryMs?: number;
    readonly shouldStop?: () => boolean;
}): Promise<T>;
