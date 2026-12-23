export interface MemoryUseInput {
    readonly root: string;
    readonly ids: readonly string[];
    readonly sessionId?: string | null;
    readonly turnId?: string | null;
    readonly callId?: string | null;
    readonly at?: string | null;
    readonly source?: string;
}
export interface MemoryUseResult {
    readonly ok: boolean;
    /** 本次回执中通过校验且实际存在的记忆 id（重复回执也如实列出）。 */
    readonly ids: readonly string[];
    /** 本次新写入的使用记录条数（幂等重复时为 0）。 */
    readonly recorded: number;
    readonly ignored: readonly string[];
    readonly duplicate: boolean;
    readonly at: string;
}
/** 记录使用回执并排队 confirmed 命中；永不因辅助写入失败而抛错。 */
export declare function recordMemoryUse(input: MemoryUseInput): Promise<MemoryUseResult>;
export interface UsageReceipt {
    readonly at: string;
    readonly sessionId: string;
    readonly turnId?: string;
    readonly callId?: string;
    readonly ids: readonly string[];
    readonly ignored: number;
    readonly source: string;
}
/** 读取使用回执（供评测/审计/后续接线消费）；坏行跳过，按时间升序返回。 */
export declare function readUsageReceipts(root: string, options?: {
    readonly days?: number;
    readonly now?: Date | string;
}): Promise<readonly UsageReceipt[]>;
