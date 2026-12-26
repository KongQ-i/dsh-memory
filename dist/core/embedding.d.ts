export type EmbeddingErrorCode = 'DISABLED' | 'MODEL_MISSING' | 'RUNTIME_MISSING' | 'LOAD_FAILED' | 'TIMEOUT' | 'RESOURCE' | 'INFERENCE_FAILED' | 'ABORTED';
/** 可识别的 embedding 不可用错误；调用方据 `code` 决定降级/日志，不应让主链崩溃。 */
export declare class EmbeddingUnavailableError extends Error {
    readonly code: EmbeddingErrorCode;
    constructor(code: EmbeddingErrorCode, message: string, cause?: unknown);
}
export declare function isEmbeddingUnavailableError(value: unknown): value is EmbeddingUnavailableError;
/** 把任意异常归一化为带 code 的 EmbeddingUnavailableError。 */
export declare function toEmbeddingError(error: unknown, fallback?: EmbeddingErrorCode): EmbeddingUnavailableError;
export interface EmbeddingModelProfile {
    /** 稳定模型 id：进入缓存哈希与缓存文件头，换模型自动失效。 */
    readonly id: string;
    /** 默认模型根下的子目录名。 */
    readonly dirName: string;
    readonly family: 'bge-zh' | 'bge-m3' | 'e5';
    /** BGE 系列用 CLS（首 token），E5 系列用 attention mask 均值。 */
    readonly pooling: 'cls' | 'mean';
    /** 查询/段落前缀（E5 必需；BGE v1.5 与 M3 不需要指令）。 */
    readonly queryPrefix: string;
    readonly passagePrefix: string;
    readonly batchSize: number;
    readonly maxTokens: number;
    /** 相对模型目录的 ONNX 文件；固定 int8 量化档（体积/延迟/质量实测最优）。 */
    readonly modelFile: string;
    readonly license: string;
    readonly upstream: string;
    /** 加载前要求的最小可用内存（MB）；不足直接 RESOURCE，不把宿主拖进换页。 */
    readonly minFreeMemoryMB: number;
}
export declare const EMBEDDING_MODEL_PROFILES: Readonly<Record<string, EmbeddingModelProfile>>;
/**
 * 默认模型档案：bge-m3-int8。
 * 合成评测（44 正例 + 8 负例）中综合 top1 0.9545（zh 0.9394 / 中英混排 1.0 / 英文查中文 1.0），
 * 负例最高相似度 0.4657 < 正例最低 0.4673，是唯一在 0.47 附近可把正负例完全分开的候选；
 * 代价是约 0.8GB 常驻 RSS 与 ~120ms/查询。详见 docs/EMBEDDING.md 与 PoC 报告。
 */
export declare const DEFAULT_EMBEDDING_PROFILE = "bge-m3-int8";
/** 约定模型根（D 盘）；不存在时回退到插件目录下 `models/`。 */
export declare const DEFAULT_MODEL_ROOT = "D:/ai/DSH/data/models/dsh-memory";
export declare function resolveDefaultModelRoot(): string;
/** 插件根目录（src/core 或 dist/core 的上两级）。 */
export declare const PLUGIN_ROOT: string;
/** 可选离线运行时回退目录（含 onnxruntime-node / onnxruntime-common / @huggingface/tokenizers）。 */
export declare function defaultVendorRuntimeDir(): string;
/**
 * 热更新安全的外部运行时缓存。原生 ONNX 模块加载后 Windows 不允许覆盖/删除对应的 .node/.dll；
 * 把它复制到插件包之外再加载，DSH 的更新就能在不重启进程的情况下删除旧插件与旧依赖。
 * 缓存只保存官方运行时文件，不含任何记忆内容。
 */
export declare function defaultRuntimeCacheDir(): string;
export declare function resolveProfile(profile: string | EmbeddingModelProfile | undefined, modelDir: string | undefined): EmbeddingModelProfile;
export type EmbeddingState = 'unconfigured' | 'idle' | 'loading' | 'ready' | 'degraded';
export interface EmbeddingStatus {
    readonly state: EmbeddingState;
    /** 模型档案 id（进入缓存哈希）。 */
    readonly model: string;
    /** 解析后的模型目录绝对路径。 */
    readonly modelDir: string;
    /** 向量维度；未加载时为 0。 */
    readonly dim: number;
    /** 运行时是否处于降级（不可用/加载失败/被禁用）。 */
    readonly degraded: boolean;
    /** 模型必需文件当前是否存在（只做 stat/exists，不加载）。 */
    readonly modelPresent: boolean;
    readonly pooling?: 'cls' | 'mean';
    readonly lastError?: {
        readonly code: EmbeddingErrorCode;
        readonly message: string;
    };
    readonly loadMs?: number;
}
export interface EmbeddingLogEvent {
    readonly level: 'info' | 'warn' | 'error';
    readonly category: 'embedding';
    readonly event: string;
    readonly message: string;
    readonly data?: Readonly<Record<string, unknown>>;
}
export type EmbeddingLogger = (event: EmbeddingLogEvent) => void;
export interface EmbedOptions {
    /** 查询文本用 query 前缀，记忆文本用 passage 前缀；默认 passage。 */
    readonly kind?: 'query' | 'passage';
    /** 整体超时（毫秒），含等待队列；默认取编码器 inferenceTimeoutMs。 */
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
}
/** 语义编码器最小接口：LocalEmbeddingEncoder 与测试 fake encoder 都实现它。 */
export interface EmbeddingEncoder {
    /** 稳定模型 id；参与向量缓存哈希。 */
    readonly modelId?: string;
    /** 当前向量维度；未加载时为 0。 */
    readonly dim?: number;
    embed(texts: readonly string[], options?: EmbedOptions): Promise<Float32Array[]>;
    status(): EmbeddingStatus;
    warmup?(options?: {
        readonly timeoutMs?: number;
        readonly signal?: AbortSignal;
    }): Promise<EmbeddingStatus>;
    unload?(): Promise<void>;
}
export interface LocalEmbeddingEncoderOptions {
    /** 精确模型目录（含 onnx/ 与 tokenizer.json）；优先级最高。 */
    readonly modelDir?: string;
    /** 档案 id 或自定义档案。 */
    readonly profile?: string | EmbeddingModelProfile;
    /** 相对模型目录的 ONNX 文件，覆盖档案默认值。 */
    readonly modelFile?: string;
    /** ONNX Runtime intra-op 线程数，默认 min(8, 可用核数)。 */
    readonly threads?: number;
    readonly batchSize?: number;
    readonly maxTokens?: number;
    /** 加载超时，默认 15000ms。 */
    readonly loadTimeoutMs?: number;
    /** 单次 embed 的默认整体超时，默认 4000ms。 */
    readonly inferenceTimeoutMs?: number;
    /** 覆盖档案的最小可用内存门槛（MB）。 */
    readonly minFreeMemoryMB?: number;
    /** 设为 true 时不加载任何运行时，直接 DISABLED。 */
    readonly disabled?: boolean;
    readonly logger?: EmbeddingLogger;
    /** 离线运行时回退目录（默认 `<pluginRoot>/vendor/embedding/node_modules`）。 */
    readonly vendorDir?: string;
    /** 可写的外部运行时缓存目录（默认 `~/.dsh/memory-runtime/embedding-v1`，可用 DSH_MEMORY_RUNTIME_CACHE 覆盖）。 */
    readonly runtimeCacheDir?: string;
    /** 为 true 时跳过常规依赖解析，强制只从 vendorDir 加载运行时（离线/自检/部署固定版本用）。 */
    readonly vendorOnly?: boolean;
    /** 失败后的重试冷却（毫秒），默认 30000；MODEL_MISSING/RUNTIME_MISSING/DISABLED 不自动重试。 */
    readonly retryCooldownMs?: number;
}
export declare class LocalEmbeddingEncoder implements EmbeddingEncoder {
    readonly modelId: string;
    readonly modelDir: string;
    private readonly profile;
    private readonly modelFile;
    private readonly threads;
    private readonly batchSize;
    private readonly maxTokens;
    private readonly loadTimeoutMs;
    private readonly inferenceTimeoutMs;
    private readonly minFreeMemoryMB;
    private readonly disabled;
    private readonly logger;
    private readonly vendorDir;
    private readonly runtimeCacheDir;
    private readonly vendorOnly;
    private readonly retryCooldownMs;
    private state;
    private session;
    private tokenizer;
    private ort;
    private hiddenSize;
    private lastError;
    private lastFailAt;
    private loadStartedAt;
    private lastLoadMs;
    private loadTask;
    private queueTail;
    private generation;
    constructor(options?: LocalEmbeddingEncoderOptions);
    get dim(): number;
    private modelPresent;
    status(): EmbeddingStatus;
    private log;
    /**
     * 把随包运行时复制到 node_modules 之外并返回可直接 require 的目录。
     * 原子 staging + 就绪标记保证中途失败不会留下半套运行时；任何失败返回 null，调用方继续走原有回退路径。
     */
    materializeRuntimeCache(): string | null;
    private loadRuntime;
    private doLoad;
    private ensureLoaded;
    private runBatch;
    private runInference;
    private enqueue;
    /**
     * 编码一组文本；返回与输入等长的 L2 归一化向量。
     * 失败时 reject `EmbeddingUnavailableError`（DISABLED / MODEL_MISSING / RUNTIME_MISSING /
     * LOAD_FAILED / TIMEOUT / RESOURCE / INFERENCE_FAILED / ABORTED）。
     */
    embed(texts: readonly string[], options?: EmbedOptions): Promise<Float32Array[]>;
    /** 预加载模型并跑一条预热文本；失败时 reject 带 code 的错误。 */
    warmup(options?: {
        readonly timeoutMs?: number;
        readonly signal?: AbortSignal;
    }): Promise<EmbeddingStatus>;
    /** 释放 ONNX 会话（把约 0.6~0.8GB 内存还给宿主）；下次 embed 会重新惰性加载。 */
    unload(): Promise<void>;
}
/** 便利构造器：语义索引默认使用 LocalEmbeddingEncoder；测试注入 fake encoder。 */
export declare function createLocalEmbeddingEncoder(options?: LocalEmbeddingEncoderOptions): LocalEmbeddingEncoder;
/** 供诊断：模型必需文件大小之和（字节），不做加载。 */
export declare function modelFootprintBytes(modelDir: string): number;
