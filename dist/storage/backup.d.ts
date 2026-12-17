import { cp, mkdir, rename, rm } from 'node:fs/promises';
import type { MemoryConfig } from '../config.js';
import type { UtcInstant } from '../contracts.js';
import { writeFileAtomic } from './atomic.js';
export interface BackupManifest {
    readonly runId: string;
    readonly archiveVersion: string;
    readonly createdAt: UtcInstant;
    readonly files: Readonly<Record<string, string>>;
}
export interface BackupResult {
    readonly dir: string;
    readonly manifest: BackupManifest;
}
export interface RestoreResult {
    readonly restored: readonly string[];
    readonly manifest: BackupManifest;
    /** 恢复前自动留的回滚快照目录；写盘失败时按它回滚。 */
    readonly rollbackDir: string;
}
interface BackupIoOverrides {
    /** 发布器：把已写完 manifest 的临时目录移交给已占位的最终目录。默认用 rename 替换空占位目录。 */
    readonly publish?: (tempDir: string, finalDir: string) => Promise<void>;
}
interface RestoreIoOverrides {
    readonly mkdir?: typeof mkdir;
    readonly rm?: typeof rm;
    readonly cp?: typeof cp;
    readonly write?: typeof writeFileAtomic;
    readonly rename?: typeof rename;
}
export declare function injectBackupFaults(root: string, options: {
    readonly runId: string;
    readonly now: UtcInstant;
    readonly label?: string;
}, faults: BackupIoOverrides): () => void;
export declare function injectRestoreFaults(root: string, options: {
    readonly now?: UtcInstant;
    readonly runId?: string;
}, faults: RestoreIoOverrides): () => void;
export declare function backupLabel(at: UtcInstant): string;
/**
 * 工具侧只允许按"备份目录名"恢复，不接受任意绝对路径：
 * 标签必须是单个合法路径片段，目录固定拼在 `<root>/backups/` 下。
 */
export declare function resolveBackupDir(root: string, label: string): string;
export declare function createBackup(root: string, options: {
    readonly runId: string;
    readonly now: UtcInstant;
    readonly label?: string;
}, config?: MemoryConfig): Promise<BackupResult>;
export declare function parseManifest(text: string): BackupManifest;
/**
 * 只读校验一份备份：manifest 结构、文件数、相对路径、真实路径包含性、大小上限与内容哈希。
 * 失败时抛错；不写盘、不创建目录。`memory_restore` 的预览阶段与 `restoreBackup` 共用它。
 */
export declare function verifyBackup(backupDir: string): Promise<BackupManifest>;
export declare function restoreBackup(root: string, backupDir: string, options: {
    readonly now?: UtcInstant;
    readonly runId?: string;
    readonly config?: MemoryConfig;
}): Promise<RestoreResult>;
export {};
