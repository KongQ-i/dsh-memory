import type { Candidate } from '../contracts.js';
import type { MemoryConfig } from '../config.js';
export type ImportOrigin = 'dsh' | 'qoder' | 'qoder-cn' | 'claude' | 'workbuddy';
export type ImportFormat = 'dsh-index' | 'markdown';
export interface ImportSource {
    /** 稳定标识，apply 时用它选中来源。 */
    readonly id: string;
    readonly origin: ImportOrigin;
    readonly path: string;
    readonly format: ImportFormat;
    readonly title: string;
    readonly preview: string;
    readonly bytes: number;
    /** 预计可导入的条目数：原生格式看 INDEX 行数，markdown 恒为 1。 */
    readonly entries: number;
    readonly importable: boolean;
    readonly reason?: string;
    /** 被 `.import-ignore.json` 命中时标记；由扫描工具按记忆库根目录填入。 */
    readonly ignored?: boolean;
}
export interface ScanOptions {
    /** 默认 os.homedir()，测试可覆盖。 */
    readonly home?: string;
    /** 额外扫描的目录（绝对路径），须先通过 allowed_import_roots 白名单校验。 */
    readonly extraRoots?: readonly string[];
    /** 文件大小上限等资源策略来源。 */
    readonly config?: MemoryConfig;
    /** 当前正在使用的记忆库根目录；扫描时跳过它，避免把自己的库重新导入一遍。 */
    readonly selfRoot?: string;
}
/**
 * 记忆正文在 facts.md 里是「一行一条」，不能带换行；INDEX 的摘要列同样不允许换行。
 * 外部 markdown 是多行的，这里压成单行再写入。
 */
export declare function flatten(text: string): string;
/**
 * 正文里不能出现保留序列：` ——` 是理由分隔符，`；tags:` 这类是字段分隔符。
 * 外部内容可能天然带有它们，这里改写成语义等价、但不触发解析的写法。
 *
 * 1.3.7：主题（key）与标签也必须走这里。之前只处理 value，
 * 一个标题为 `A | B` 或标签为 `AI, ML` 的外部文件会让整批导入在序列化时抛错。
 */
export declare function sanitizeFreeText(text: string): string;
/**
 * 候选校验要求 3–6 个不重复标签。外部来源的标签往往不足 3 个，
 * 这里补齐来源与迁移标记，并按上限截断。
 */
export declare function normalizeTags(base: readonly string[], origin: ImportOrigin): readonly string[];
/** 去掉 `--- ... ---` 包裹的 frontmatter，返回元数据与正文。 */
export declare function splitFrontmatter(text: string): {
    meta: Readonly<Record<string, string>>;
    body: string;
};
/** 标题优先级：frontmatter.name → 首个 ATX 标题 → 文件名。 */
export declare function deriveTitle(meta: Readonly<Record<string, string>>, body: string, path: string): string;
/**
 * 按来源提取真正的记忆正文。
 * WorkBuddy 的格式是「标题 + 版本头 + `## Memory Block` 段」，记忆只在该段里；
 * 其余来源统一去 frontmatter、去首个标题。
 */
export declare function extractBody(origin: ImportOrigin, text: string): string;
/** 扫描本机所有已知记忆目录，返回可导入与不可导入的源（含原因）。 */
export declare function scanImportSources(options?: ScanOptions): Promise<ImportSource[]>;
/** 读取一个源并展开成候选；不可导入的源返回空数组。 */
export declare function candidatesFromSource(source: ImportSource, config: MemoryConfig): Promise<Candidate[]>;
