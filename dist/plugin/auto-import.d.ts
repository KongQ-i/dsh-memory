import type { MemoryConfig } from '../config.js';
/** 标记文件：记录最近一次自动导入的自然日与统计。 */
export declare const AUTO_IMPORT_MARKER = ".auto-import.json";
export interface AutoImportMarker {
    /** 最近一次执行的本地自然日（YYYY-MM-DD，按 display_timezone）。 */
    readonly lastRunDay: string;
    /** 最近一次尝试的本地自然日（失败也算尝试，不改变 lastRunDay 的完成语义）。 */
    readonly lastAttemptDay?: string;
    /** 最近一次尝试是否完整成功。 */
    readonly ok?: boolean;
    /** 最近一次尝试失败/被拒的条数。 */
    readonly failed?: number;
    readonly attemptedAt: string;
    readonly scanned: number;
    readonly imported: number;
    readonly duplicate: number;
}
export interface AutoImportOutcome {
    readonly ran: boolean;
    readonly imported: number;
    readonly scanned: number;
    /** 本次是否已完整成功并写入今日完成标记；失败时保留今日可重试语义。 */
    readonly marked?: boolean;
    readonly failed?: number;
    readonly reason?: string;
}
/** 按配置时区取本地自然日，用作「今天是否已经跑过」的键。 */
export declare function dayKey(date: Date, timeZone: string): string;
export declare function autoImportOnFirstRun(root: string, config?: MemoryConfig, 
/** 扫描起点，默认 os.homedir()；测试可覆盖。 */
scanHome?: string, 
/** 当前时间，默认 now；测试可覆盖。 */
now?: Date, 
/** 宿主卸载时中止抢锁等待（插件已卸载不应继续后台重试）。 */
gate?: {
    readonly shouldStop?: () => boolean;
}): Promise<AutoImportOutcome>;
