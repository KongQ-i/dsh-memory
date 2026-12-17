import type { UtcInstant } from '../contracts.js';
export interface QuotaUsage {
    readonly hour: number;
    readonly day: number;
}
export declare function readQuota(root: string): Promise<string[]>;
/** 当前小时与当前自然日（UTC）已新增的条数。 */
export declare function quotaUsage(timestamps: readonly string[], now: UtcInstant): QuotaUsage;
export declare function readQuotaUsage(root: string, now: UtcInstant): Promise<QuotaUsage>;
/** 记录一次成功提交的新增条数；顺带清理 24 小时前的旧记录。 */
export declare function recordQuotaCreated(root: string, count: number, now: UtcInstant): Promise<void>;
