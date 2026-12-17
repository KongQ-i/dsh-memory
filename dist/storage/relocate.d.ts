import type { MemoryConfig } from '../config.js';
import type { UtcInstant } from '../contracts.js';
export interface RelocateOptions {
    readonly root: string;
    readonly target: string;
    /** 只做校验，不复制任何文件。 */
    readonly dryRun?: boolean;
    /** 只放宽同步盘/网络盘告警，不能放宽 allowed_relocate_roots 白名单。 */
    readonly allowUnsafeTarget?: boolean;
    readonly config?: MemoryConfig;
    readonly now?: UtcInstant;
    readonly runId?: string;
}
export interface RelocateResult {
    readonly ok: boolean;
    readonly target: string;
    readonly dryRun: boolean;
    readonly copiedFiles: number;
    readonly copiedBytes: number;
    readonly rowsBefore: number;
    readonly rowsAfter: number;
    /** 可放行但需要知情的提示。 */
    readonly warnings: readonly string[];
    /** 阻断性问题。 */
    readonly problems: readonly string[];
    /** 迁移完成后需要的动作。 */
    readonly nextSteps: readonly string[];
}
export declare function relocateMemory(options: RelocateOptions): Promise<RelocateResult>;
