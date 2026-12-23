import type { PluginLogger } from '../log.js';
export declare const RUNTIME_LOG_LEVELS: readonly ["info", "warn", "error"];
export type RuntimeLogLevel = typeof RUNTIME_LOG_LEVELS[number];
export declare const RUNTIME_LOG_CATEGORIES: readonly ["lifecycle", "config", "recall", "embedding", "tools", "attribution", "archive", "trash", "cleanup", "import", "system", "error"];
export type RuntimeLogCategory = typeof RUNTIME_LOG_CATEGORIES[number];
export declare const RUNTIME_LOG_DEFAULT_LIMIT = 20;
export declare const RUNTIME_LOG_MAX_LIMIT = 50;
export declare const RUNTIME_LOG_DEFAULT_BUDGET = 800;
export declare const RUNTIME_LOG_MAX_BUDGET = 2000;
export declare const RUNTIME_LOG_RETENTION_DAYS = 14;
export interface RuntimeLogInput {
    readonly level?: RuntimeLogLevel | string;
    readonly category?: RuntimeLogCategory | string;
    readonly event: string;
    readonly message?: string;
    readonly data?: unknown;
    readonly at?: string;
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly callId?: string;
    readonly traceId?: string;
}
/**
 * 写入一条结构化运行日志。永不抛错：入参非法回落安全默认，磁盘失败返回 false。
 */
export declare function logRuntimeEvent(root: string, input: RuntimeLogInput): Promise<boolean>;
export interface RuntimeLogEntry {
    readonly at: string;
    readonly level: RuntimeLogLevel;
    readonly category: RuntimeLogCategory;
    readonly event: string;
    readonly message: string;
    readonly data?: unknown;
    readonly traceId?: string;
    readonly turnId?: string;
    readonly callId?: string;
    readonly sessionId?: string;
}
export interface RuntimeLogQuery {
    readonly level?: RuntimeLogLevel | string;
    readonly category?: RuntimeLogCategory | string;
    readonly limit?: number;
    readonly cursor?: string | null;
    readonly budgetTokens?: number;
    readonly now?: Date | string;
}
export interface RuntimeLogsPage {
    readonly entries: readonly RuntimeLogEntry[];
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
    readonly truncated: boolean;
    readonly estimatedTokens: number;
}
/**
 * 读取运行日志：最新在前；支持 level/category 过滤、游标分页、Token 预算截断。
 * 预算不足时先保留 error/warn 与最新事件；被丢弃或被压缩即标 truncated。
 */
export declare function readRuntimeLogs(root: string, query?: RuntimeLogQuery): Promise<RuntimeLogsPage>;
/** 最近告警计数（供 `memory_status` 附带线索）：默认近 24 小时 warn/error 条数。 */
export declare function countRuntimeLogAlerts(root: string, options?: {
    readonly now?: Date;
    readonly windowMs?: number;
}): Promise<{
    readonly warn: number;
    readonly error: number;
}>;
/**
 * 包装现有 `.debug.log` 日志句柄：原样写旧日志（兼容不变），并把 info/warn/error
 * 同步桥接到结构化运行日志。debug 仅保留旧日志，避免每次 GET 配置都刷运行日志。
 */
export declare function bridgePluginLogger(root: string, inner: PluginLogger): PluginLogger;
/** 读取随包版本号（读不到返回空串，不影响日志）。 */
export declare function readPluginVersion(): string;
