export type ReceiptLedger = Readonly<Record<string, string>>;
export declare function readReceipts(root: string): Promise<ReceiptLedger>;
/** 首次占用返回 true；已占用返回 false，调用方据此跳过重复计数。 */
export declare function claimReceipt(root: string, key: string, at: string): Promise<boolean>;
/** 写分片失败时撤销占用，避免事件被永久跳过。 */
export declare function releaseReceipt(root: string, key: string): Promise<boolean>;
/**
 * 按时间裁剪回执账本（L3）：删除时间戳早于保留期的条目，返回删除条数。
 * 不能按会话水位随便删：只按记录时间，保留期内的事件重放仍能去重。
 */
export declare function pruneReceipts(root: string, keepMs: number, nowMs: number): Promise<number>;
