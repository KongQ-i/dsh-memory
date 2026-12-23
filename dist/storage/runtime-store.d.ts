export declare const RUNTIME_DIR = ".runtime";
export interface RuntimeStorePolicy {
    readonly prefix: string;
    readonly retentionDays: number;
    readonly maxFileBytes: number;
    readonly maxTotalBytes: number;
}
export declare const TELEMETRY_POLICY: RuntimeStorePolicy;
export declare const RUNTIME_LOG_POLICY: RuntimeStorePolicy;
export declare const USAGE_POLICY: RuntimeStorePolicy;
export type RuntimeStoreErrorCode = 'symlink' | 'not-directory' | 'not-file' | 'containment' | 'invalid-policy';
export declare class RuntimeStoreError extends Error {
    readonly code: RuntimeStoreErrorCode;
    constructor(code: RuntimeStoreErrorCode, message: string);
}
/**
 * 追加一条记录（同步落盘 + 有界重试，返回 Promise 以保持异步调用风格）。
 * 调用方若要隔离失败，需要自行 try/catch（logRuntimeEvent 等已包好）。
 */
export declare function appendRuntimeRecord(root: string, policy: RuntimeStorePolicy, record: unknown, options?: {
    readonly now?: Date;
    readonly retries?: number;
}): Promise<void>;
/** 兼容占位：同步追加没有悬空排队写入，读取前无需等待。 */
export declare function flushRuntimeWrites(_root: string, _policy: Pick<RuntimeStorePolicy, 'prefix'>): Promise<void>;
export interface LoadedRuntimeRecord {
    readonly value: unknown;
    readonly file: string;
    readonly line: number;
}
export interface RuntimeRecordsLoad {
    readonly records: readonly LoadedRuntimeRecord[];
    readonly skipped: number;
    readonly files: readonly string[];
}
/**
 * 读取 `.runtime/<prefix>-*.jsonl` 的全部可解析记录（按日期/轮转从旧到新）。
 * `.runtime` 缺失 → 空结果；符号链接目录/文件一律拒绝或跳过；坏行只计数不抛错。
 */
export declare function readRuntimeRecords(root: string, policy: RuntimeStorePolicy): Promise<RuntimeRecordsLoad>;
/** 供测试/清理脚本使用：显式按保留期清理当前前缀文件。 */
export declare function pruneRuntimeFiles(root: string, policy: RuntimeStorePolicy, now?: Date): Promise<void>;
