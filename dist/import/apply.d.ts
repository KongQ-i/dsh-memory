import type { MemoryConfig } from '../config.js';
export interface ImportApplyOptions {
    /** 目标记忆库根目录（`.import-ignore.json` 也从这里读）。 */
    readonly root: string;
    readonly config: MemoryConfig;
    /** 只导入这些源 id；省略表示全部可导入源。 */
    readonly ids?: readonly string[];
    readonly dryRun?: boolean;
    readonly extraRoots?: readonly string[];
    /** 扫描起点，默认 os.homedir()；测试可覆盖。 */
    readonly scanHome?: string;
}
export interface ImportApplyResult {
    readonly scanned: number;
    readonly selected: number;
    readonly candidates: number;
    readonly imported: number;
    readonly duplicate: number;
    readonly deferred: number;
    /** 待重试队列已满而被拒绝入队的条数（未写入、旧队列保留）。 */
    readonly rejected: number;
    /** 因主题已存在而跳过、绝不覆盖的条数。 */
    readonly conflicted: number;
    readonly skipped: number;
    /** 被 `.import-ignore.json` 整源排除的数量。 */
    readonly ignoredSources: number;
    /** 被 `.import-ignore.json` 按主题排除的候选数量。 */
    readonly ignoredCandidates: number;
    readonly dryRun: boolean;
    readonly quotaBypassed: boolean;
    readonly failed: readonly {
        readonly id: string;
        readonly reason: string;
    }[];
}
/** 把频控上限放大到安全整数上限，其余配置保持不变。 */
export declare function unlimitedImportConfig(config: MemoryConfig): MemoryConfig;
export declare function applyImportSources(options: ImportApplyOptions): Promise<ImportApplyResult>;
