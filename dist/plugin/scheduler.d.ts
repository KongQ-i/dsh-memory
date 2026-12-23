import type { Context } from '@deepseek-ai/cordis';
import type { MemoryConfig } from '../config.js';
import type { UtcInstant } from '../contracts.js';
export interface DueArchiveResult {
    readonly hour: string;
    readonly written: number;
    readonly consumedPending: number;
    /** 该小时归档返回的告警（如 `fuse-fade 拟21 实20 顺延1`）；无告警时缺省。 */
    readonly warning?: string;
    /** 该小时失败时的可见原因；失败不会中断后续小时的补跑。 */
    readonly error?: string;
}
export declare function clockIsStable(root: string, now: UtcInstant): Promise<boolean>;
/**
 * 补跑 cursor 之后到「上一个已结束整点」之间的所有小时；返回每个小时的执行摘要。
 *
 * 关键：归档的目标是**已经结束**的小时。命中分片按小时键写入（`hits/<session>/<YYYY-MM-DD-HH>.log`），
 * 归档只读自己那个小时的分片。若在 11:00:01 归档 11 点（刚开始），10 点的命中永远读不到，
 * 强化、复活、移冷与分片清理整体失效。
 */
export declare function runDueArchives(root: string, config: MemoryConfig, options?: {
    now?: UtcInstant;
    clockStable?: boolean;
    log?: PluginLogger;
}): Promise<{
    stable: boolean;
    hours: string[];
    results: DueArchiveResult[];
    /** 因 48 小时补跑上限而未执行的小时数。 */
    truncated: number;
    /** 被污染的 cursor（超过最后一个已结束整点）原值；已回退并重跑该小时。 */
    healedCursor: string | null;
}>;
/** 与宿主生命周期绑定：ctx.effect 返回清理函数，插件卸载时停掉定时器。 */
export declare function startArchiveLifecycle(ctx: Context, root: string, config: MemoryConfig, options?: {
    now?: UtcInstant;
    clockStable?: boolean;
    /** 注入日志句柄；省略时自建一份 `<root>/.debug.log` 记录器。 */
    log?: PluginLogger;
}): Promise<void>;
/** 归档/恢复/告警的最小日志契约（与 `createLogger` 的返回值兼容）。 */
export interface PluginLogger {
    error(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
}
/**
 * 故障必须可见，但不能刷屏。
 *
 * 以前 `catch(() => undefined)` 把归档/恢复的异常完全吞掉：只要 pending.md 或 INDEX.md
 * 里有一行解析不了，每小时归档就都失败、cursor 冻结、命中不强化、pending 永不重放，
 * 而日志里一个字都没有。这里每类故障一个计数器：首次与换错立即记，
 * 之后每 FAILURE_LOG_EVERY 次记一条，次数累计在 data.repeats 里。
 * 只记日志，不改变重试与停止语义；返回是否真的写了日志。
 */
export declare function createFailureReporter(log: PluginLogger, label: string): (error: unknown, extra?: Record<string, unknown>) => boolean;
