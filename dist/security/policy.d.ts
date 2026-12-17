import type { MemoryConfig } from '../config.js';
/** 把任意会话 id 映射成可安全用于文件名与 receipt key 的片段。 */
export declare function safeSessionId(sessionId: string): string;
export declare function stableStepKey(parts: readonly string[]): string;
export declare function expandHome(value: string): string;
/** 所有自由文本字段的长度上限，防止单条记忆撑爆 INDEX/facts。 */
export declare function assertFieldLengths(candidate: {
    key: string;
    value: string;
    reason: string;
    tags: readonly string[];
}, maxChars: number): void;
/**
 * 额外导入根目录白名单校验。
 *
 * 白名单为空表示**禁用**：不配置 `allowed_import_roots` 就不允许任何额外目录。
 * （0.7.1–1.3.6 是「为空即不限制」，模型可以拿 extra_roots 读取本机任意目录的 .md，
 * 写进记忆库后再用 memory_read_entry 读回来。）
 * 网络路径一律拒绝，避免把 UNC 路径变成任意文件读取入口。
 */
export declare function assertAllowedExtraRoots(roots: readonly string[], config: MemoryConfig): string[];
/**
 * 迁移目标白名单校验。
 *
 * 白名单为空表示**禁用**：不配置 `allowed_relocate_roots` 就不允许迁移。
 * （0.7.1–1.3.6 是「为空即不限制」，模型可以把整个记忆库复制到任意目录。）
 * 同步盘只给警告，不阻断；网络盘由 `checkMemoryRoot` 按 `allow_unsafe_target` 决定。
 */
export declare function assertAllowedRelocateTarget(target: string, config: MemoryConfig): {
    target: string;
    warning: string | null;
};
