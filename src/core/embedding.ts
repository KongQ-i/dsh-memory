/**
 * 本地语义向量编码器（2.6.0）。
 *
 * 设计目标：
 * - **纯本地离线**：ONNX Runtime（CPU）+ 本地模型目录，不发起任何网络请求、不调用外部 API；
 *   记忆内容与查询只在本进程内参与推理。
 * - **惰性 + 不阻塞主链**：构造不加载模型/运行时；首次 embed/warmup 才加载。任何失败都以
 *   `EmbeddingUnavailableError`（带稳定 code）抛出，由调用方安全降级到确定性路径。
 * - **资源有界**：单次调用文本数、批大小、最大 token 数、线程数均有上限；加载前检查可用内存，
 *   推理 OOM 归类为 RESOURCE；超时/AbortSignal 通过竞速与批间检查尽快返回（原生推理本身不可取消，
 *   但会被串行队列兜住，不会堆积并发）。
 * - **可替换**：`EmbeddingEncoder` 是接口，测试注入 fake encoder 即可离线验证索引/缓存逻辑。
 *
 * 运行时与模型都允许外置：依赖 `onnxruntime-node@1.30.0` + `@huggingface/tokenizers@0.3.0`
 * （package.json dependencies），也可把二者（含 onnxruntime-common）放到
 * `<pluginRoot>/vendor/embedding/node_modules/` 作为离线回退（win32-x64 CPU 约 28.7MB）。
 * 模型约定放在 `D:/ai/DSH/data/models/dsh-memory/<profile>/`，可用 `DSH_MEMORY_MODEL_ROOT`、
 * `DSH_MEMORY_EMBEDDING_MODEL_DIR`、`DSH_MEMORY_EMBEDDING_PROFILE` 覆盖。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, freemem, homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 错误与通用工具
// ---------------------------------------------------------------------------

export type EmbeddingErrorCode =
  | 'DISABLED'
  | 'MODEL_MISSING'
  | 'RUNTIME_MISSING'
  | 'LOAD_FAILED'
  | 'TIMEOUT'
  | 'RESOURCE'
  | 'INFERENCE_FAILED'
  | 'ABORTED';

/** 可识别的 embedding 不可用错误；调用方据 `code` 决定降级/日志，不应让主链崩溃。 */
export class EmbeddingUnavailableError extends Error {
  readonly code: EmbeddingErrorCode;

  constructor(code: EmbeddingErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'EmbeddingUnavailableError';
    this.code = code;
    if (cause !== undefined)
      (this as { cause?: unknown }).cause = cause;
  }
}

export function isEmbeddingUnavailableError(value: unknown): value is EmbeddingUnavailableError {
  if (value instanceof EmbeddingUnavailableError)
    return true;
  if (value === null || typeof value !== 'object')
    return false;
  const candidate = value as { name?: unknown; code?: unknown };
  return candidate.name === 'EmbeddingUnavailableError' && typeof candidate.code === 'string';
}

const RESOURCE_PATTERN = /out of memory|bad[_ ]alloc|cannot allocate|allocation failed|not enough memory|insufficient memory|enomem|std::bad_alloc|memory limit/i;

/** 把任意异常归一化为带 code 的 EmbeddingUnavailableError。 */
export function toEmbeddingError(error: unknown, fallback: EmbeddingErrorCode = 'INFERENCE_FAILED'): EmbeddingUnavailableError {
  if (isEmbeddingUnavailableError(error))
    return error;
  const message = error instanceof Error ? error.message : String(error);
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError')
    return new EmbeddingUnavailableError('ABORTED', message || 'embedding aborted', error);
  if (RESOURCE_PATTERN.test(message))
    return new EmbeddingUnavailableError('RESOURCE', `local embedding resource exhausted: ${message}`, error);
  return new EmbeddingUnavailableError(fallback, message || 'local embedding failed', error);
}

function abortedError(): EmbeddingUnavailableError {
  return new EmbeddingUnavailableError('ABORTED', 'local embedding aborted');
}

function timeoutError(timeoutMs: number, stage: string): EmbeddingUnavailableError {
  return new EmbeddingUnavailableError('TIMEOUT', `local embedding ${stage} timed out after ${Math.round(timeoutMs)}ms`);
}

// ---------------------------------------------------------------------------
// 模型档案（profile）
// ---------------------------------------------------------------------------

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

export const EMBEDDING_MODEL_PROFILES: Readonly<Record<string, EmbeddingModelProfile>> = Object.freeze({
  'bge-m3-int8': Object.freeze({
    id: 'bge-m3-int8', dirName: 'bge-m3-int8', family: 'bge-m3', pooling: 'cls',
    queryPrefix: '', passagePrefix: '', batchSize: 8, maxTokens: 512,
    modelFile: 'onnx/model_int8.onnx', license: 'MIT', upstream: 'BAAI/bge-m3', minFreeMemoryMB: 512,
  }),
  'bge-base-zh-v1.5-int8': Object.freeze({
    id: 'bge-base-zh-v1.5-int8', dirName: 'bge-base-zh-v1.5-int8', family: 'bge-zh', pooling: 'cls',
    queryPrefix: '', passagePrefix: '', batchSize: 16, maxTokens: 512,
    modelFile: 'onnx/model_int8.onnx', license: 'MIT', upstream: 'BAAI/bge-base-zh-v1.5', minFreeMemoryMB: 256,
  }),
  'bge-small-zh-v1.5-int8': Object.freeze({
    id: 'bge-small-zh-v1.5-int8', dirName: 'bge-small-zh-v1.5-int8', family: 'bge-zh', pooling: 'cls',
    queryPrefix: '', passagePrefix: '', batchSize: 32, maxTokens: 512,
    modelFile: 'onnx/model_int8.onnx', license: 'MIT', upstream: 'BAAI/bge-small-zh-v1.5', minFreeMemoryMB: 128,
  }),
  'multilingual-e5-base-int8': Object.freeze({
    id: 'multilingual-e5-base-int8', dirName: 'multilingual-e5-base-int8', family: 'e5', pooling: 'mean',
    queryPrefix: 'query: ', passagePrefix: 'passage: ', batchSize: 16, maxTokens: 512,
    modelFile: 'onnx/model_int8.onnx', license: 'MIT', upstream: 'intfloat/multilingual-e5-base', minFreeMemoryMB: 320,
  }),
});

/**
 * 默认模型档案：bge-m3-int8。
 * 合成评测（44 正例 + 8 负例）中综合 top1 0.9545（zh 0.9394 / 中英混排 1.0 / 英文查中文 1.0），
 * 负例最高相似度 0.4657 < 正例最低 0.4673，是唯一在 0.47 附近可把正负例完全分开的候选；
 * 代价是约 0.8GB 常驻 RSS 与 ~120ms/查询。详见 docs/EMBEDDING.md 与 PoC 报告。
 */
export const DEFAULT_EMBEDDING_PROFILE = 'bge-m3-int8';

/** 约定模型根（D 盘）；不存在时回退到插件目录下 `models/`。 */
export const DEFAULT_MODEL_ROOT = 'D:/ai/DSH/data/models/dsh-memory';

export function resolveDefaultModelRoot(): string {
  const env = process.env.DSH_MEMORY_MODEL_ROOT?.trim();
  if (env)
    return env;
  if (existsSync(DEFAULT_MODEL_ROOT))
    return DEFAULT_MODEL_ROOT;
  if (existsSync('D:/ai/DSH/data/models'))
    return 'D:/ai/DSH/data/models/dsh-memory';
  return join(PLUGIN_ROOT, 'models');
}

/** 插件根目录（src/core 或 dist/core 的上两级）。 */
export const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** 可选离线运行时回退目录（含 onnxruntime-node / onnxruntime-common / @huggingface/tokenizers）。 */
export function defaultVendorRuntimeDir(): string {
  return join(PLUGIN_ROOT, 'vendor', 'embedding', 'node_modules');
}

/**
 * 热更新安全的外部运行时缓存。原生 ONNX 模块加载后 Windows 不允许覆盖/删除对应的 .node/.dll；
 * 把它复制到插件包之外再加载，DSH 的更新就能在不重启进程的情况下删除旧插件与旧依赖。
 * 缓存只保存官方运行时文件，不含任何记忆内容。
 */
export function defaultRuntimeCacheDir(): string {
  const override = process.env.DSH_MEMORY_RUNTIME_CACHE?.trim();
  if (override !== undefined && override !== '') return resolve(override);
  return join(homedir(), '.dsh', 'memory-runtime', 'embedding-v1');
}

function detectProfileForKey(dir: string): EmbeddingModelProfile {
  const name = basename(dir).toLowerCase();
  const prof = EMBEDDING_MODEL_PROFILES;
  if (name.includes('bge-m3'))
    return prof['bge-m3-int8']!;
  if (name.includes('e5'))
    return prof['multilingual-e5-base-int8']!;
  if (name.includes('base') && name.includes('zh'))
    return prof['bge-base-zh-v1.5-int8']!;
  if (name.includes('small') && name.includes('zh'))
    return prof['bge-small-zh-v1.5-int8']!;
  return prof[DEFAULT_EMBEDDING_PROFILE]!;
}

export function resolveProfile(profile: string | EmbeddingModelProfile | undefined, modelDir: string | undefined): EmbeddingModelProfile {
  if (profile !== undefined) {
    if (typeof profile === 'string') {
      const found = EMBEDDING_MODEL_PROFILES[profile];
      if (!found)
        throw new EmbeddingUnavailableError('LOAD_FAILED', `unknown embedding profile: ${profile}`);
      return found;
    }
    return profile;
  }
  const envProfile = process.env.DSH_MEMORY_EMBEDDING_PROFILE?.trim();
  const dir = modelDir ?? process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR?.trim();
  if (dir) {
    // 显式模型目录：若它恰好是约定档案目录名，则按名字识别；否则按目录名/环境档案推断。
    if (envProfile !== undefined && envProfile !== '' && EMBEDDING_MODEL_PROFILES[envProfile] && basename(dir) === EMBEDDING_MODEL_PROFILES[envProfile]!.dirName)
      return EMBEDDING_MODEL_PROFILES[envProfile]!;
    return detectProfileForKey(dir);
  }
  if (envProfile !== undefined && envProfile !== '') {
    if (envProfile === 'default')
      return EMBEDDING_MODEL_PROFILES[DEFAULT_EMBEDDING_PROFILE]!;
    const found = EMBEDDING_MODEL_PROFILES[envProfile];
    if (!found)
      throw new EmbeddingUnavailableError('LOAD_FAILED', `unknown embedding profile in DSH_MEMORY_EMBEDDING_PROFILE: ${envProfile}`);
    return found;
  }
  return EMBEDDING_MODEL_PROFILES[DEFAULT_EMBEDDING_PROFILE]!;
}

// ---------------------------------------------------------------------------
// 状态 / 日志 / 接口
// ---------------------------------------------------------------------------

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
  readonly lastError?: { readonly code: EmbeddingErrorCode; readonly message: string };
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
  warmup?(options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }): Promise<EmbeddingStatus>;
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

// ---------------------------------------------------------------------------
// 运行时最小结构类型（不绑死 onnxruntime-node 的 TS 类型，便于 vendor/替换）
// ---------------------------------------------------------------------------

interface OrtTensorLike {
  readonly dims: readonly number[];
  readonly type?: string;
  readonly data: Float32Array | ArrayLike<number>;
}

interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, OrtTensorLike>>;
  release?(): Promise<void>;
}

interface OrtModuleLike {
  readonly Tensor: new (type: string, data: BigInt64Array, dims: readonly number[]) => unknown;
  readonly InferenceSession: {
    create(path: string, options?: Record<string, unknown>): Promise<OrtSessionLike>;
  };
  readonly env?: { readonly versions?: Readonly<Record<string, string>> };
}

interface EncodingLike {
  readonly ids: ArrayLike<number>;
  readonly attention_mask?: ArrayLike<number>;
}

interface TokenizerLike {
  encode(text: string, options?: { add_special_tokens?: boolean; truncation?: boolean | string; max_length?: number | null }): EncodingLike;
}

type TokenizerCtorLike = new (tokenizer: unknown, config: unknown) => TokenizerLike;

interface RuntimeBundle {
  readonly ort: OrtModuleLike;
  readonly Tokenizer: TokenizerCtorLike;
  readonly source: 'cache' | 'module' | 'vendor';
}

const MIN_TOKENS = 8;
const MAX_TOKENS_LIMIT = 8192;
const MAX_TEXTS_PER_CALL = 2048;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// 超时/Abort 竞速
// ---------------------------------------------------------------------------

function raceWithDeadline<T>(promise: Promise<T>, deadline: number, signal: AbortSignal | undefined, stage: string, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = (): void => finish(() => rejectPromise(abortedError()));
    const remaining = Math.max(0, deadline - performance.now());
    const timer = setTimeout(() => finish(() => rejectPromise(timeoutError(timeoutMs, stage))), remaining);
    if (signal) {
      if (signal.aborted)
        return finish(() => rejectPromise(abortedError()));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      value => finish(() => resolvePromise(value)),
      (error: unknown) => finish(() => rejectPromise(toEmbeddingError(error))),
    );
  });
}

// ---------------------------------------------------------------------------
// LocalEmbeddingEncoder
// ---------------------------------------------------------------------------

export class LocalEmbeddingEncoder implements EmbeddingEncoder {
  readonly modelId: string;
  readonly modelDir: string;
  private readonly profile: EmbeddingModelProfile;
  private readonly modelFile: string;
  private readonly threads: number;
  private readonly batchSize: number;
  private readonly maxTokens: number;
  private readonly loadTimeoutMs: number;
  private readonly inferenceTimeoutMs: number;
  private readonly minFreeMemoryMB: number;
  private readonly disabled: boolean;
  private readonly logger: EmbeddingLogger | undefined;
  private readonly vendorDir: string;
  private readonly runtimeCacheDir: string;
  private readonly vendorOnly: boolean;
  private readonly retryCooldownMs: number;

  private state: EmbeddingState;
  private session: OrtSessionLike | null = null;
  private tokenizer: TokenizerLike | null = null;
  private ort: OrtModuleLike | null = null;
  private hiddenSize = 0;
  private lastError: EmbeddingUnavailableError | null = null;
  private lastFailAt = 0;
  private loadStartedAt = 0;
  private lastLoadMs: number | undefined;
  private loadTask: Promise<void> | null = null;
  private queueTail: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(options: LocalEmbeddingEncoderOptions = {}) {
    const envDisabled = process.env.DSH_MEMORY_EMBEDDING_DISABLED;
    this.disabled = options.disabled === true || envDisabled === '1' || envDisabled === 'true';
    const explicitDir = options.modelDir?.trim() || process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR?.trim() || undefined;
    this.profile = resolveProfile(options.profile, explicitDir);
    this.modelId = this.profile.id;
    this.modelDir = explicitDir !== undefined ? resolve(explicitDir) : join(resolveDefaultModelRoot(), this.profile.dirName);
    const modelFileOption = options.modelFile?.trim();
    this.modelFile = modelFileOption !== undefined && modelFileOption !== ''
      ? (isAbsolute(modelFileOption) ? modelFileOption : join(this.modelDir, modelFileOption))
      : join(this.modelDir, this.profile.modelFile);
    this.threads = Math.max(1, Math.floor(options.threads ?? Math.min(8, availableParallelism())));
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? this.profile.batchSize));
    this.maxTokens = Math.min(MAX_TOKENS_LIMIT, Math.max(MIN_TOKENS, Math.floor(options.maxTokens ?? this.profile.maxTokens)));
    this.loadTimeoutMs = Math.max(100, Math.floor(options.loadTimeoutMs ?? 15000));
    this.inferenceTimeoutMs = Math.max(50, Math.floor(options.inferenceTimeoutMs ?? 4000));
    this.minFreeMemoryMB = Math.max(0, Math.floor(options.minFreeMemoryMB ?? this.profile.minFreeMemoryMB));
    this.logger = options.logger;
    this.vendorDir = options.vendorDir ?? defaultVendorRuntimeDir();
    this.runtimeCacheDir = options.runtimeCacheDir ?? defaultRuntimeCacheDir();
    this.vendorOnly = options.vendorOnly === true;
    this.retryCooldownMs = Math.max(0, Math.floor(options.retryCooldownMs ?? 30000));
    if (this.disabled) {
      this.state = 'unconfigured';
      this.lastError = new EmbeddingUnavailableError('DISABLED', 'local embedding disabled (DSH_MEMORY_EMBEDDING_DISABLED or options.disabled)');
    } else {
      this.state = 'idle';
    }
  }

  get dim(): number {
    return this.hiddenSize;
  }

  private modelPresent(): boolean {
    return existsSync(this.modelFile) && existsSync(join(this.modelDir, 'tokenizer.json')) && existsSync(join(this.modelDir, 'tokenizer_config.json'));
  }

  status(): EmbeddingStatus {
    const base = {
      state: this.state,
      model: this.profile.id,
      modelDir: this.modelDir,
      dim: this.hiddenSize,
      degraded: this.disabled || this.state === 'degraded' || this.lastError !== null,
      modelPresent: this.modelPresent(),
      pooling: this.profile.pooling,
      ...(this.lastError ? { lastError: { code: this.lastError.code, message: this.lastError.message } } : {}),
      ...(this.lastLoadMs !== undefined ? { loadMs: this.lastLoadMs } : {}),
    } satisfies EmbeddingStatus;
    return base;
  }

  private log(level: EmbeddingLogEvent['level'], event: string, message: string, data?: Record<string, unknown>): void {
    if (!this.logger)
      return;
    try {
      this.logger({ level, category: 'embedding', event, message, ...(data ? { data } : {}) });
    } catch {
      // 日志回调自身异常不得影响推理
    }
  }

  /**
   * 把随包运行时复制到 node_modules 之外并返回可直接 require 的目录。
   * 原子 staging + 就绪标记保证中途失败不会留下半套运行时；任何失败返回 null，调用方继续走原有回退路径。
   */
  materializeRuntimeCache(): string | null {
    if (this.vendorOnly || !existsSync(this.vendorDir)) return null;
    const cacheDir = this.runtimeCacheDir;
    const marker = join(cacheDir, '.ready-v1');
    try {
      if (existsSync(marker)) return cacheDir;
      const parent = dirname(cacheDir);
      mkdirSync(parent, { recursive: true });
      const staging = join(parent, `.staging-${process.pid}-${Date.now()}`);
      mkdirSync(staging, { recursive: true });
      try {
        for (const relative of ['onnxruntime-node', 'onnxruntime-common', join('@huggingface', 'tokenizers')]) {
          const destination = join(staging, 'node_modules', relative);
          mkdirSync(dirname(destination), { recursive: true });
          cpSync(join(this.vendorDir, relative), destination, { recursive: true });
        }
        writeFileSync(join(staging, '.ready-v1'), 'runtime-cache-v1\n', 'utf8');
        try {
          renameSync(staging, cacheDir);
        } catch (renameError) {
          // 另一个 DSH 进程可能刚完成同一份缓存的原子落位。
          if (!existsSync(marker)) throw renameError;
        }
      } finally {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      }
      return existsSync(marker) ? cacheDir : null;
    } catch {
      return null;
    }
  }

  private loadRuntime(): RuntimeBundle {
    const req = createRequire(import.meta.url);
    // 首选插件包之外的运行时副本：不锁住 node_modules，DSH 原生更新才能停用旧版、替换依赖。
    const cacheDir = this.materializeRuntimeCache();
    if (cacheDir !== null) {
      try {
        const cachedOrt = req(join(cacheDir, 'node_modules', 'onnxruntime-node')) as Partial<OrtModuleLike> | undefined;
        const cachedTokenizers = req(join(cacheDir, 'node_modules', '@huggingface', 'tokenizers')) as { Tokenizer?: unknown } | undefined;
        if (cachedOrt && typeof cachedOrt.InferenceSession?.create === 'function' && typeof cachedOrt.Tensor === 'function' && typeof cachedTokenizers?.Tokenizer === 'function')
          return { ort: cachedOrt as OrtModuleLike, Tokenizer: cachedTokenizers.Tokenizer as TokenizerCtorLike, source: 'cache' };
      } catch {
        // 缓存损坏或跨平台不兼容时回退到依赖/随包运行时，不阻断确定性降级路径。
      }
    }
    let ort: unknown;
    let ortSource: RuntimeBundle['source'] = 'module';
    let ortError = '';
    if (this.vendorOnly) {
      try {
        ort = req(join(this.vendorDir, 'onnxruntime-node'));
        ortSource = 'vendor';
      } catch (vendorError) {
        throw new EmbeddingUnavailableError(
          'RUNTIME_MISSING',
          `onnxruntime-node runtime is not available in vendorDir ${this.vendorDir}: ${errorText(vendorError)}`,
          vendorError,
        );
      }
    } else {
      try {
        ort = req('onnxruntime-node');
      } catch (primary) {
        ortError = errorText(primary);
        try {
          ort = req(join(this.vendorDir, 'onnxruntime-node'));
          ortSource = 'vendor';
        } catch (vendorError) {
          throw new EmbeddingUnavailableError(
            'RUNTIME_MISSING',
            `onnxruntime-node runtime is not available (install dependencies or provide ${join(this.vendorDir, 'onnxruntime-node')}). module: ${ortError}; vendor: ${errorText(vendorError)}`,
            primary,
          );
        }
      }
    }
    const ortModule = ort as Partial<OrtModuleLike> | undefined;
    if (!ortModule || typeof ortModule.InferenceSession?.create !== 'function' || typeof ortModule.Tensor !== 'function')
      throw new EmbeddingUnavailableError('RUNTIME_MISSING', 'onnxruntime-node loaded but does not expose InferenceSession/Tensor');
    let tokenizers: unknown;
    let tokError = '';
    if (this.vendorOnly) {
      try {
        tokenizers = req(join(this.vendorDir, '@huggingface', 'tokenizers'));
      } catch (vendorError) {
        throw new EmbeddingUnavailableError(
          'RUNTIME_MISSING',
          `@huggingface/tokenizers is not available in vendorDir ${this.vendorDir}: ${errorText(vendorError)}`,
          vendorError,
        );
      }
    } else {
      try {
        tokenizers = req('@huggingface/tokenizers');
      } catch (primary) {
        tokError = errorText(primary);
        try {
          tokenizers = req(join(this.vendorDir, '@huggingface', 'tokenizers'));
        } catch (vendorError) {
          throw new EmbeddingUnavailableError(
            'RUNTIME_MISSING',
            `@huggingface/tokenizers is not available (install dependencies or provide ${join(this.vendorDir, '@huggingface', 'tokenizers')}). module: ${tokError}; vendor: ${errorText(vendorError)}`,
            primary,
          );
        }
      }
    }
    const tokenizerCtor = (tokenizers as { Tokenizer?: unknown } | undefined)?.Tokenizer;
    if (typeof tokenizerCtor !== 'function')
      throw new EmbeddingUnavailableError('RUNTIME_MISSING', '@huggingface/tokenizers loaded but does not export Tokenizer');
    return { ort: ortModule as OrtModuleLike, Tokenizer: tokenizerCtor as TokenizerCtorLike, source: ortSource };
  }

  private async doLoad(): Promise<void> {
    const tokenizerPath = join(this.modelDir, 'tokenizer.json');
    const tokenizerConfigPath = join(this.modelDir, 'tokenizer_config.json');
    const modelFilePath = this.modelFile;
    const missing: string[] = [];
    if (!existsSync(modelFilePath))
      missing.push(modelFilePath);
    if (!existsSync(tokenizerPath))
      missing.push(tokenizerPath);
    if (!existsSync(tokenizerConfigPath))
      missing.push(tokenizerConfigPath);
    if (missing.length > 0) {
      throw new EmbeddingUnavailableError(
        'MODEL_MISSING',
        `local embedding model files missing under ${this.modelDir}: ${missing.map(p => basename(p)).join(', ')}. Expected profile ${this.profile.id} (${this.profile.upstream}); set DSH_MEMORY_EMBEDDING_MODEL_DIR or DSH_MEMORY_MODEL_ROOT, or install the model directory described in docs/EMBEDDING.md`,
      );
    }
    if (this.minFreeMemoryMB > 0) {
      const freeMB = freemem() / 1048576;
      if (freeMB < this.minFreeMemoryMB) {
        throw new EmbeddingUnavailableError(
          'RESOURCE',
          `insufficient free memory to load local embedding model ${this.profile.id}: ${freeMB.toFixed(0)}MB available < ${this.minFreeMemoryMB}MB required`,
        );
      }
    }
    const runtime = this.loadRuntime();
    let tokenizerJson: unknown;
    let tokenizerConfig: unknown = {};
    let modelConfig: { hidden_size?: unknown } = {};
    try {
      tokenizerJson = JSON.parse(readFileSync(tokenizerPath, 'utf8'));
      if (existsSync(tokenizerConfigPath))
        tokenizerConfig = JSON.parse(readFileSync(tokenizerConfigPath, 'utf8'));
      const configPath = join(this.modelDir, 'config.json');
      if (existsSync(configPath))
        modelConfig = JSON.parse(readFileSync(configPath, 'utf8')) as { hidden_size?: unknown };
    } catch (error) {
      throw new EmbeddingUnavailableError('LOAD_FAILED', `failed to read embedding model metadata under ${this.modelDir}: ${errorText(error)}`, error);
    }
    let tokenizer: TokenizerLike;
    try {
      tokenizer = new runtime.Tokenizer(tokenizerJson, tokenizerConfig);
    } catch (error) {
      throw new EmbeddingUnavailableError('LOAD_FAILED', `failed to initialize tokenizer for ${this.modelDir}: ${errorText(error)}`, error);
    }
    const t0 = performance.now();
    let session: OrtSessionLike;
    try {
      session = await runtime.ort.InferenceSession.create(modelFilePath, {
        executionProviders: ['cpu'],
        intraOpNumThreads: this.threads,
        interOpNumThreads: 1,
        graphOptimizationLevel: 'all',
      });
    } catch (error) {
      const message = errorText(error);
      const code: EmbeddingErrorCode = RESOURCE_PATTERN.test(message) ? 'RESOURCE' : 'LOAD_FAILED';
      throw new EmbeddingUnavailableError(code, `failed to load ONNX embedding model ${modelFilePath}: ${message}`, error);
    }
    const hidden = Number(modelConfig.hidden_size);
    this.generation += 1;
    this.ort = runtime.ort;
    this.tokenizer = tokenizer;
    this.session = session;
    this.hiddenSize = Number.isFinite(hidden) && hidden > 0 ? Math.floor(hidden) : 0;
    this.lastLoadMs = Math.round(performance.now() - t0);
    this.log('info', 'embedding.model.loaded', `local embedding model ready: ${this.profile.id}`, {
      model: this.profile.id, modelDir: this.modelDir, dim: this.hiddenSize, runtime: runtime.source, loadMs: this.lastLoadMs,
      ort: runtime.ort.env?.versions?.node ?? null, threads: this.threads,
    });
  }

  private async ensureLoaded(deadline: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted)
      throw abortedError();
    if (this.disabled)
      throw this.lastError ?? new EmbeddingUnavailableError('DISABLED', 'local embedding disabled');
    if (this.state === 'ready' && this.session !== null && this.tokenizer !== null)
      return;
    if (this.lastError !== null) {
      const permanent = this.lastError.code === 'MODEL_MISSING' || this.lastError.code === 'RUNTIME_MISSING' || this.lastError.code === 'DISABLED';
      if (permanent || performance.now() - this.lastFailAt < this.retryCooldownMs)
        throw this.lastError;
      this.lastError = null; // 冷却结束，允许重试
    }
    if (this.loadTask === null) {
      this.state = 'loading';
      this.loadStartedAt = performance.now();
      this.log('info', 'embedding.model.loading', `loading local embedding model ${this.profile.id}`, { model: this.profile.id, modelDir: this.modelDir });
      const task = this.doLoad().then(
        () => {
          this.state = 'ready';
          this.lastError = null;
          this.loadTask = null;
        },
        (error: unknown) => {
          const failure = toEmbeddingError(error, 'LOAD_FAILED');
          this.state = 'degraded';
          this.lastError = failure;
          this.lastFailAt = performance.now();
          this.loadTask = null;
          this.log('warn', 'embedding.model.degraded', `local embedding unavailable (${failure.code}): ${failure.message}`, { model: this.profile.id, code: failure.code, durationMs: Math.round(performance.now() - this.loadStartedAt) });
          throw failure;
        },
      );
      this.loadTask = task;
    }
    await raceWithDeadline(this.loadTask, deadline, signal, 'load', timeoutMs);
  }

  private async runBatch(tokenized: readonly { ids: readonly number[]; mask: readonly number[] }[]): Promise<Float32Array[]> {
    const session = this.session;
    if (session === null)
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'embedding session is not loaded');
    const ort = this.ort;
    if (ort === null)
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'embedding runtime Tensor constructor is unavailable');
    const count = tokenized.length;
    let maxLen = 1;
    for (const item of tokenized) {
      if (item.ids.length > maxLen)
        maxLen = item.ids.length;
    }
    const ids = new BigInt64Array(count * maxLen);
    const mask = new BigInt64Array(count * maxLen);
    for (let i = 0; i < count; i++) {
      const item = tokenized[i]!;
      const base = i * maxLen;
      for (let j = 0; j < item.ids.length; j++) {
        ids[base + j] = BigInt(item.ids[j]!);
        mask[base + j] = BigInt(item.mask[j] ?? 1);
      }
    }
    const feeds: Record<string, unknown> = {
      input_ids: new ort.Tensor('int64', ids, [count, maxLen]),
      attention_mask: new ort.Tensor('int64', mask, [count, maxLen]),
    };
    if (session.inputNames.includes('token_type_ids'))
      feeds.token_type_ids = new ort.Tensor('int64', new BigInt64Array(count * maxLen), [count, maxLen]);
    let outputs: Record<string, OrtTensorLike>;
    try {
      outputs = await session.run(feeds);
    } catch (error) {
      throw toEmbeddingError(error, 'INFERENCE_FAILED');
    }
    const outputName = session.outputNames.includes('last_hidden_state')
      ? 'last_hidden_state'
      : session.outputNames.includes('sentence_embedding')
        ? 'sentence_embedding'
        : session.outputNames[0];
    const tensor = outputName !== undefined ? outputs[outputName] : undefined;
    if (!tensor || tensor.dims.length < 2)
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', `ONNX embedding model returned an unexpected output (${session.outputNames.join(', ')})`);
    if (tensor.type !== undefined && tensor.type !== 'float32')
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', `unsupported ONNX output tensor type: ${tensor.type}`);
    const data = tensor.data as ArrayLike<number>;
    const dims = tensor.dims;
    const isPooled = dims.length === 2; // [batch, hidden]
    const hidden = isPooled ? dims[1]! : dims[2]!;
    if (hidden <= 0)
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'ONNX embedding model returned an empty hidden size');
    if (this.hiddenSize === 0)
      this.hiddenSize = hidden;
    else if (this.hiddenSize !== hidden)
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', `embedding dimension mismatch: expected ${this.hiddenSize}, got ${hidden}`);
    const result: Float32Array[] = [];
    for (let i = 0; i < count; i++) {
      const vector = new Float32Array(hidden);
      if (isPooled) {
        const offset = i * hidden;
        for (let d = 0; d < hidden; d++)
          vector[d] = data[offset + d] ?? 0;
      } else if (this.profile.pooling === 'cls') {
        const offset = (i * maxLen) * hidden; // 首 token（[CLS]）所在行
        for (let d = 0; d < hidden; d++)
          vector[d] = data[offset + d] ?? 0;
      } else {
        const item = tokenized[i]!;
        let countMasked = 0;
        for (let j = 0; j < item.ids.length; j++) {
          if ((item.mask[j] ?? 1) === 0)
            continue;
          countMasked += 1;
          const offset = (i * maxLen + j) * hidden;
          for (let d = 0; d < hidden; d++)
            vector[d] = vector[d]! + (data[offset + d] ?? 0);
        }
        if (countMasked > 0) {
          for (let d = 0; d < hidden; d++)
            vector[d] = vector[d]! / countMasked;
        }
      }
      let normSq = 0;
      let finite = true;
      for (let d = 0; d < hidden; d++) {
        const value = vector[d]!;
        if (!Number.isFinite(value)) {
          finite = false;
          break;
        }
        normSq += value * value;
      }
      if (!finite)
        throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'ONNX embedding model produced a non-finite vector');
      const norm = Math.sqrt(normSq);
      if (norm > 1e-12) {
        for (let d = 0; d < hidden; d++)
          vector[d] = vector[d]! / norm;
      }
      result.push(vector);
    }
    return result;
  }

  private async runInference(prepared: readonly string[], deadline: number, timeoutMs: number, signal?: AbortSignal): Promise<Float32Array[]> {
    const tokenizer = this.tokenizer;
    if (tokenizer === null)
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'embedding tokenizer is not loaded');
    if (signal?.aborted)
      throw abortedError();
    if (performance.now() >= deadline)
      throw timeoutError(timeoutMs, 'inference');
    let tokenized: { ids: number[]; mask: number[] }[];
    try {
      tokenized = prepared.map(text => {
        const encoding = tokenizer.encode(text, { add_special_tokens: true, truncation: true, max_length: this.maxTokens });
        const ids = Array.from(encoding.ids, value => Number(value));
        const rawMask = encoding.attention_mask !== undefined ? Array.from(encoding.attention_mask, value => Number(value)) : ids.map(() => 1);
        const mask = rawMask.length === ids.length ? rawMask : ids.map(() => 1);
        return { ids, mask };
      });
    } catch (error) {
      throw new EmbeddingUnavailableError('INFERENCE_FAILED', `local embedding tokenization failed: ${errorText(error)}`, error);
    }
    const result = new Array<Float32Array>(tokenized.length);
    // 同批内按 token 长度升序，减少 padding 浪费；输出按原下标回填。
    const order = tokenized.map((_item, index) => index).sort((a, b) => tokenized[a]!.ids.length - tokenized[b]!.ids.length || a - b);
    for (let start = 0; start < order.length; start += this.batchSize) {
      if (signal?.aborted)
        throw abortedError();
      if (performance.now() >= deadline)
        throw timeoutError(timeoutMs, 'inference');
      const slice = order.slice(start, start + this.batchSize);
      const vectors = await this.runBatch(slice.map(index => tokenized[index]!));
      if (signal?.aborted)
        throw abortedError();
      for (let k = 0; k < slice.length; k++)
        result[slice[k]!] = vectors[k]!;
      if (start + this.batchSize < order.length) {
        // 批间让出事件循环，避免长索引阻塞宿主事件循环。
        await new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));
      }
    }
    return result;
  }

  private enqueue<T>(task: () => Promise<T>, deadline: number, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const run = async (): Promise<T> => {
      if (signal?.aborted)
        throw abortedError();
      if (performance.now() >= deadline)
        throw timeoutError(timeoutMs, 'inference');
      return task();
    };
    const result = this.queueTail.then(run, run);
    this.queueTail = result.then(() => undefined, () => undefined);
    return raceWithDeadline(result, deadline, signal, 'inference', timeoutMs);
  }

  /**
   * 编码一组文本；返回与输入等长的 L2 归一化向量。
   * 失败时 reject `EmbeddingUnavailableError`（DISABLED / MODEL_MISSING / RUNTIME_MISSING /
   * LOAD_FAILED / TIMEOUT / RESOURCE / INFERENCE_FAILED / ABORTED）。
   */
  async embed(texts: readonly string[], options: EmbedOptions = {}): Promise<Float32Array[]> {
    if (this.disabled)
      throw this.lastError ?? new EmbeddingUnavailableError('DISABLED', 'local embedding disabled');
    if (options.signal?.aborted)
      throw abortedError();
    const list = Array.from(texts, value => (typeof value === 'string' ? value : String(value ?? '')));
    if (list.length === 0)
      return [];
    if (list.length > MAX_TEXTS_PER_CALL)
      throw new EmbeddingUnavailableError('RESOURCE', `too many texts in one embedding call: ${list.length} > ${MAX_TEXTS_PER_CALL}`);
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? this.inferenceTimeoutMs));
    const deadline = performance.now() + timeoutMs;
    const kind = options.kind ?? 'passage';
    const prefix = kind === 'query' ? this.profile.queryPrefix : this.profile.passagePrefix;
    const prepared = prefix === '' ? list : list.map(text => prefix + text);
    await this.ensureLoaded(deadline, timeoutMs, options.signal);
    const generation = this.generation;
    const result = await this.enqueue(
      () => (generation === this.generation ? this.runInference(prepared, deadline, timeoutMs, options.signal) : Promise.reject(new EmbeddingUnavailableError('INFERENCE_FAILED', 'embedding encoder was unloaded during inference'))),
      deadline, timeoutMs, options.signal,
    );
    return result;
  }

  /** 预加载模型并跑一条预热文本；失败时 reject 带 code 的错误。 */
  async warmup(options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<EmbeddingStatus> {
    const timeoutMs = Math.max(100, Math.floor(options.timeoutMs ?? Math.max(15000, this.loadTimeoutMs + this.inferenceTimeoutMs)));
    const deadline = performance.now() + timeoutMs;
    await this.ensureLoaded(deadline, timeoutMs, options.signal);
    await this.enqueue(
      () => this.runInference(['warmup 本地语义向量预热'], deadline, timeoutMs, options.signal),
      deadline, timeoutMs, options.signal,
    );
    return this.status();
  }

  /** 释放 ONNX 会话（把约 0.6~0.8GB 内存还给宿主）；下次 embed 会重新惰性加载。 */
  async unload(): Promise<void> {
    try {
      await this.queueTail;
    } catch {
      // ignore
    }
    const session = this.session;
    this.session = null;
    this.tokenizer = null;
    this.ort = null;
    this.hiddenSize = 0;
    this.lastLoadMs = undefined;
    this.generation += 1;
    if (!this.disabled) {
      this.state = 'idle';
      this.lastError = null;
      this.loadTask = null;
    }
    try {
      await session?.release?.();
    } catch {
      // 释放失败不影响降级状态
    }
  }
}

/** 便利构造器：语义索引默认使用 LocalEmbeddingEncoder；测试注入 fake encoder。 */
export function createLocalEmbeddingEncoder(options: LocalEmbeddingEncoderOptions = {}): LocalEmbeddingEncoder {
  return new LocalEmbeddingEncoder(options);
}

/** 供诊断：模型必需文件大小之和（字节），不做加载。 */
export function modelFootprintBytes(modelDir: string): number {
  let total = 0;
  for (const relative of ['onnx/model_int8.onnx', 'tokenizer.json', 'tokenizer_config.json', 'config.json']) {
    const full = join(modelDir, relative);
    try {
      total += statSync(full).size;
    } catch {
      // 文件缺失不计
    }
  }
  return total;
}
