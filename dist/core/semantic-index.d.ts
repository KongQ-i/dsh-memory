import { DEFAULT_EMBEDDING_PROFILE } from './embedding.js';
import type { EmbeddingEncoder, EmbeddingErrorCode, EmbeddingStatus, LocalEmbeddingEncoderOptions } from './embedding.js';
/** 本模块只读取这三个字段（IndexEntry 结构兼容，不需要 value/reason/file 等）。 */
export interface SemanticEntry {
    readonly id: string;
    readonly topic: string;
    readonly summary: string;
    readonly tags?: readonly string[];
}
export interface SemanticCandidate {
    readonly id: string;
    /** 原始余弦相似度，[-1,1]；不随 lexical 混合改变，用于校准阈值。 */
    readonly similarity: number;
    /** 仅在调用方提供 `lexical` 时出现：归一到 [0,1] 的确定性词面分（缺失按 0）。 */
    readonly lexical?: number;
    /** 排序分：未提供 lexical 时 = similarity；否则 = (1-w)*similarity + w*lexical。 */
    readonly score: number;
}
export interface SemanticQueryOptions {
    /** 返回条数上限，默认 8；<=0 或非法返回空。 */
    readonly topK?: number;
    /** 只保留 `similarity >= minSimilarity` 的候选（按原始余弦过滤，不是混合分）；默认不过滤。 */
    readonly minSimilarity?: number;
    /** 整体超时（含补齐缺失向量与查询编码），默认 4000ms。 */
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    /** 可选：确定性通道分数（如词面/标签分，建议归一到 0..1）；提供后输出带 lexical 并参与排序。 */
    readonly lexical?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
    /** 混合权重，默认 0.35；仅当提供 lexical 时生效。 */
    readonly lexicalWeight?: number;
}
export interface SemanticBuildOptions {
    readonly signal?: AbortSignal;
    /** 构建总预算（毫秒），默认 buildTimeoutMs（180000）；耗尽时返回 partial:true 并保留已完成向量。 */
    readonly timeoutMs?: number;
    readonly onProgress?: (progress: {
        readonly total: number;
        readonly indexed: number;
        readonly encoded: number;
    }) => void;
}
export interface SemanticBuildResult {
    readonly total: number;
    readonly indexed: number;
    readonly encoded: number;
    readonly reused: number;
    readonly durationMs: number;
    /** true 表示预算耗尽提前结束，已完成批次已落盘；再次调用 build 会从断点续建。 */
    readonly partial: boolean;
}
export type SemanticQueryOutcome = {
    readonly ok: true;
    readonly candidates: readonly SemanticCandidate[];
} | {
    readonly ok: false;
    readonly candidates: readonly [];
    readonly degraded: true;
    readonly error: {
        readonly code: EmbeddingErrorCode;
        readonly message: string;
    };
};
export interface SemanticCacheStats {
    readonly memoryEntries: number;
    readonly diskEntries: number;
    readonly cacheFile: string | null;
    readonly cacheLoaded: boolean;
    readonly cacheCorrupt: boolean;
    readonly lastIndex?: {
        readonly total: number;
        readonly indexed: number;
        readonly missing: number;
    };
}
export interface SemanticIndexStatus extends EmbeddingStatus {
    readonly cache: SemanticCacheStats;
}
export interface SemanticIndexOptions extends LocalEmbeddingEncoderOptions {
    /** 注入 fake/自定义编码器（测试用）；提供时不再创建 LocalEmbeddingEncoder。 */
    readonly encoder?: EmbeddingEncoder;
    /** 磁盘缓存文件路径；`null` 显式禁用磁盘缓存；未提供时取环境变量或模型目录下默认路径。 */
    readonly cacheFile?: string | null;
    /** 内存 LRU 上限，默认 6000。 */
    readonly maxEntries?: number;
    /** query 默认超时（毫秒），默认 4000。 */
    readonly timeoutMs?: number;
    /** build 默认总预算（毫秒），默认 180000。 */
    readonly buildTimeoutMs?: number;
    /** 每次向编码器提交的条目数，默认 32；决定超时/进度落盘的粒度。 */
    readonly chunkSize?: number;
}
export declare const EMBEDDING_TEXT_VERSION = "v1";
/**
 * 记忆条目的向量文本：主题 + 摘要 + 标签（不包含正文 value/reason）。
 * 上限：主题 240 字、摘要 1200 字、标签最多 24 个各 48 字；最终再由模型 maxTokens 截断。
 */
export declare function entryEmbeddingText(entry: SemanticEntry): string;
/** 内容哈希：模型 id + 文本格式版本 + 向量文本。 */
export declare function entryContentHash(modelId: string, embeddingText: string): string;
export declare class SemanticIndex {
    readonly encoder: EmbeddingEncoder;
    readonly cacheFile: string | null;
    private readonly timeoutMs;
    private readonly buildTimeoutMs;
    private readonly chunkSize;
    private readonly maxEntries;
    private readonly logger;
    private readonly memory;
    private readonly disk;
    private cacheLoaded;
    private cacheCorrupt;
    private cacheWriteFailed;
    private pendingSave;
    private lastIndex;
    constructor(options?: SemanticIndexOptions);
    private log;
    private get modelId();
    private get dimHint();
    status(): SemanticIndexStatus;
    private loadCache;
    private persist;
    private putMemory;
    private storeRecord;
    private hasValidVector;
    private lookupVector;
    private prepare;
    /**
     * 增量失效：`invalidate(id)` 删除单条缓存（移入回收站/删除/合并后调用）；`invalidate()` 清空全部。
     * 内容更新不需要手动调用——哈希变化会自动重算。
     */
    invalidate(id?: string): void;
    /** 保留 activeIds 内的缓存，剔除其余条目（库裁剪后调用）；返回剔除数量。 */
    prune(activeIds: Iterable<string>): number;
    private ensureVectors;
    /**
     * 语义查询：返回 `{id, similarity, lexical?, score}`，按 score 降序。
     * 不修改传入 entries，不读写真实库；失败时 reject `EmbeddingUnavailableError`（见 tryQuery 安全版）。
     */
    query(entries: readonly SemanticEntry[], text: string, options?: SemanticQueryOptions): Promise<readonly SemanticCandidate[]>;
    /** 安全查询：任何失败都收成 `{ok:false, degraded:true, error:{code,message}, candidates:[]}`，永不抛出。 */
    tryQuery(entries: readonly SemanticEntry[], text: string, options?: SemanticQueryOptions): Promise<SemanticQueryOutcome>;
    /**
     * 增量构建向量索引（不写真实库、不改 entries）。缺失向量按 chunkSize 分批编码并周期性落盘。
     * 返回本次新增 encoded、复用 reused、已索引 indexed 与是否因预算 partial；仅 embedding 不可用
     * （除 TIMEOUT 外）会抛出带 code 的错误——TIMEOUT 以 partial:true 返回，便于后续续建。
     */
    build(entries: readonly SemanticEntry[], options?: SemanticBuildOptions): Promise<SemanticBuildResult>;
    /** 预加载模型并预热（不构建索引）；返回状态。失败时 reject 带 code 的错误。 */
    warmup(options?: {
        readonly timeoutMs?: number;
        readonly signal?: AbortSignal;
    }): Promise<SemanticIndexStatus>;
    /** 释放内存缓存并让编码器卸载 ONNX 会话（如需把 ~0.8GB 内存还给宿主）。 */
    dispose(): Promise<void>;
}
export declare function createSemanticIndex(options?: SemanticIndexOptions): SemanticIndex;
/** 进程级默认实例（按环境变量解析模型与缓存路径）；构造惰性，不加载模型。 */
export declare function getDefaultSemanticIndex(options?: SemanticIndexOptions): SemanticIndex;
export declare function resetDefaultSemanticIndex(): void;
/** 使用默认实例查询；失败抛 EmbeddingUnavailableError。 */
export declare function semanticQuery(entries: readonly SemanticEntry[], text: string, options?: SemanticQueryOptions): Promise<readonly SemanticCandidate[]>;
/** 使用默认实例的安全查询；失败返回 degraded 结果。 */
export declare function trySemanticQuery(entries: readonly SemanticEntry[], text: string, options?: SemanticQueryOptions): Promise<SemanticQueryOutcome>;
export { DEFAULT_EMBEDDING_PROFILE };
