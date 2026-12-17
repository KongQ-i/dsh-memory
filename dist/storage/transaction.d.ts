import type { UtcInstant } from '../contracts.js';
import type { PreparedTransaction } from '../core/journal.js';
export interface TransactionPaths {
    readonly root: string;
}
export interface ApplyOutcome {
    readonly status: 'applied' | 'reconcile';
    readonly reconciled: string | null;
    readonly written: number;
    readonly skipped: number;
}
export interface RecoveryReport {
    readonly recovered: readonly string[];
    readonly completed: readonly string[];
    readonly reconciled: readonly {
        readonly stem: string;
        readonly target: string;
    }[];
}
export interface StoredTransaction {
    readonly hour: UtcInstant;
    readonly archiveVersion: string;
    readonly stem: string;
}
export declare function parseTransactionStem(stem: string): {
    hour: UtcInstant;
    archiveVersion: string;
    /** 新格式文件名第三段带的 runId；旧格式没有这一段。 */
    runId?: string;
};
/**
 * 事务文件名：`<hour>#<version>` 之后追加 runId 段。
 *
 * 旧格式只有 `<hour>#<version>`，同小时同版本必然重名：上一轮未应用的 journal
 * 会被下一轮 prepareTransaction 同名覆盖，崩溃恢复再也看不到它（已实测丢数据）。
 */
export declare function stemOf(transaction: PreparedTransaction): string;
export declare function readCursorHour(root: string): Promise<UtcInstant | null>;
export declare function advanceCursor(root: string, hour: UtcInstant): Promise<boolean>;
/**
 * 把 cursor 强制写回指定整点。
 *
 * 只用于自愈：1.3.6 及更早里 memory_remember 会把 cursor 推到「现在」，
 * 于是它比最后一个已结束整点还晚，`advanceCursor` 的单调性又拒绝回退，
 * 归档链路就此冻结。这里由调度器在检测到污染时调用一次。
 */
export declare function resetCursor(root: string, hour: UtcInstant): Promise<UtcInstant>;
/**
 * `advanceCursor` 决定这条事务在崩溃恢复时要不要推进归档 cursor。
 *
 * 小时归档 true（不推进会重跑该小时、命中被重复消费）；
 * memory_remember / 导入 false（推进会让那一小时的归档被永久跳过）。
 * 调用方这几处不能改，所以缺省按事务形状判定：只有归档会写 decay-report.md。
 * 显式传 `options.advanceCursor` 可以覆盖。
 */
export declare function prepareTransaction(root: string, transaction: PreparedTransaction, options?: {
    advanceCursor?: boolean;
}): Promise<string>;
export interface ApplyTransactionOptions {
    /** 每次落盘前复核锁仍由自己持有；锁丢失（心跳失败/被抢占）时立即停止后续写入。 */
    readonly assertHeld?: () => Promise<void>;
}
export declare function applyTransaction(root: string, transaction: PreparedTransaction, options?: ApplyTransactionOptions): Promise<ApplyOutcome>;
/**
 * 普通写入口在规划前先恢复本根任何未决 `.txn`（M5a）：
 * 同进程上次中途失败后继续服务时，不能在「半应用」状态上继续叠加新事务。
 * 若有需要人工的 reconcile 证据，直接拒绝继续写而不是覆盖未知内容。
 */
export declare function recoverBeforeWrite(root: string): Promise<RecoveryReport>;
/**
 * 提交事务。
 *
 * `advanceCursor` 默认 true（小时归档）：cursor 表示「已归档到哪个整点」，
 * 调度器从 cursor+1h 起算。若每次 memory_remember / 导入都推进 cursor，
 * 那一小时的归档会被永久跳过，命中分片永不消费。
 * 因此非归档写入必须传 `advanceCursor: false`。
 *
 * stem 不一定是 stemOf(transaction)：同签名重试时 prepareTransaction 会改用带
 * `@n` 后缀的唯一 stem，这里按实际 prepare 的记录提交，绝不误伤旧 journal。
 */
export declare function commitTransaction(root: string, transaction: PreparedTransaction, committedAt: UtcInstant, options?: {
    advanceCursor?: boolean;
    assertHeld?: () => Promise<void>;
}): Promise<void>;
export declare function recoverTransactions(root: string): Promise<RecoveryReport>;
