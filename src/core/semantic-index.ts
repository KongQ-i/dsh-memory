/**
 * 本地语义向量索引与查询（2.6.0）。
 *
 * - 编码对象仅为 IndexEntry 的 `topic + summary + tags`（不读正文 value/reason，不碰真实库）；
 *   文本规范化后按 `modelId + 文本版本 + 文本` 的 sha256 做内容哈希，条目 id + 哈希相同即复用向量。
 *   条目内容更新/整合后哈希变化自动重算；移入回收站/删除后用 `invalidate(id)` 增量剔除。
 * - 向量缓存：内存 LRU（默认 6000 条）+ 可选磁盘文件（JSON，仅存 id→{hash, base64(float32)}，
 *   不落任何原始记忆文本）。磁盘缓存损坏/模型不匹配自动丢弃并重建；写盘失败只降级为内存缓存。
 * - 首次构建按 `chunkSize` 分批（每批之间让出事件循环、批后落盘进度），1800 条在后台可接受；
 *   超时不会丢已完成批次的向量。`query()` 在预算内补齐缺失向量；如条目很多首次查询可能
 *   TIMEOUT 降级——建议宿主启动后在后台调用 `build(entries)`，查询走缓存（~百毫秒内）。
 * - `query()` 返回按 `score` 降序的 `{id, similarity, lexical?, score}`；`similarity` 是原始余弦
 *   [-1,1]（用于阈值/校准），`score` 在未提供 lexical 时等于 similarity，提供时是
 *   `(1-lexicalWeight)*similarity + lexicalWeight*lexical`（lexical 归一到 [0,1]）。
 * - 失败语义：`query()` reject `EmbeddingUnavailableError`（带 code）；`tryQuery()` 永不抛出，
 *   返回 `{ok:false, degraded:true, error:{code,message}, candidates:[]}`，供调用方安全降级。
 * - 纯离线：本模块不引入任何网络能力；测试可注入 fake `EmbeddingEncoder`。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  DEFAULT_EMBEDDING_PROFILE,
  EmbeddingUnavailableError,
  LocalEmbeddingEncoder,
  toEmbeddingError,
} from './embedding.ts';
import type {
  EmbeddingEncoder,
  EmbeddingErrorCode,
  EmbeddingLogEvent,
  EmbeddingLogger,
  EmbeddingStatus,
  LocalEmbeddingEncoderOptions,
} from './embedding.ts';

// ---------------------------------------------------------------------------
// 公共类型
// ---------------------------------------------------------------------------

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
  readonly onProgress?: (progress: { readonly total: number; readonly indexed: number; readonly encoded: number }) => void;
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

export type SemanticQueryOutcome =
  | { readonly ok: true; readonly candidates: readonly SemanticCandidate[] }
  | {
    readonly ok: false;
    readonly candidates: readonly [];
    readonly degraded: true;
    readonly error: { readonly code: EmbeddingErrorCode; readonly message: string };
  };

export interface SemanticCacheStats {
  readonly memoryEntries: number;
  readonly diskEntries: number;
  readonly cacheFile: string | null;
  readonly cacheLoaded: boolean;
  readonly cacheCorrupt: boolean;
  readonly lastIndex?: { readonly total: number; readonly indexed: number; readonly missing: number };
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

export const EMBEDDING_TEXT_VERSION = 'v1';
const CACHE_FILE_VERSION = 1;
const SAVE_EVERY_NEW_VECTORS = 64;

// ---------------------------------------------------------------------------
// 文本 / 哈希 / 向量工具
// ---------------------------------------------------------------------------

function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string')
    return '';
  const collapsed = value.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

/**
 * 记忆条目的向量文本：主题 + 摘要 + 标签（不包含正文 value/reason）。
 * 上限：主题 240 字、摘要 1200 字、标签最多 24 个各 48 字；最终再由模型 maxTokens 截断。
 */
export function entryEmbeddingText(entry: SemanticEntry): string {
  const topic = cleanText(entry.topic, 240);
  const summary = cleanText(entry.summary, 1200);
  const rawTags = Array.isArray(entry.tags) ? entry.tags : [];
  const tags = rawTags.map(tag => cleanText(tag, 48)).filter(tag => tag !== '').slice(0, 24);
  return `${topic}\n${summary}${tags.length > 0 ? '\n' + tags.join('、') : ''}`;
}

/** 内容哈希：模型 id + 文本格式版本 + 向量文本。 */
export function entryContentHash(modelId: string, embeddingText: string): string {
  return createHash('sha256').update(modelId).update('\0').update(EMBEDDING_TEXT_VERSION).update('\0').update(embeddingText).digest('hex');
}

function encodeVector(vector: Float32Array): string {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64');
}

function decodeVector(base64: string): Float32Array | null {
  try {
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length === 0 || bytes.length % 4 !== 0)
      return null;
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    return new Float32Array(copy);
  } catch {
    return null;
  }
}

function cosine(a: Float32Array, b: Float32Array): number {
  const length = a.length;
  if (length !== b.length || length === 0)
    return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 1e-12 || !Number.isFinite(denom))
    return 0;
  const value = dot / denom;
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value))
    return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function readLexical(
  lexical: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  id: string,
): number | undefined {
  const maybeMap = lexical as ReadonlyMap<string, number>;
  if (typeof maybeMap.get === 'function')
    return maybeMap.get(id);
  const value = (lexical as Readonly<Record<string, number>>)[id];
  return typeof value === 'number' ? value : undefined;
}

function abortError(): EmbeddingUnavailableError {
  return new EmbeddingUnavailableError('ABORTED', 'local semantic query aborted');
}

function budgetTimeout(timeoutMs: number): EmbeddingUnavailableError {
  return new EmbeddingUnavailableError('TIMEOUT', `local semantic query timed out after ${Math.round(timeoutMs)}ms`);
}

/** 即使注入的 encoder 不守 timeoutMs/signal，也在预算处返回（底层调用继续但被丢弃）。 */
function raceWithBudget<T>(promise: Promise<T>, deadline: number, timeoutMs: number, signal: AbortSignal | undefined): Promise<T> {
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
    const onAbort = (): void => finish(() => rejectPromise(abortError()));
    const timer = setTimeout(() => finish(() => rejectPromise(budgetTimeout(timeoutMs))), Math.max(0, deadline - performance.now()));
    if (signal) {
      if (signal.aborted)
        return finish(() => rejectPromise(abortError()));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    promise.then(
      value => finish(() => resolvePromise(value)),
      (error: unknown) => finish(() => rejectPromise(toEmbeddingError(error))),
    );
  });
}

function yieldEventLoop(): Promise<void> {
  return new Promise<void>(resolveImmediate => setImmediate(resolveImmediate));
}

function dedupeEntries(entries: readonly SemanticEntry[]): SemanticEntry[] {
  const unique: SemanticEntry[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(entries))
    return unique;
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object')
      continue;
    if (typeof entry.id !== 'string' || entry.id === '' || seen.has(entry.id))
      continue;
    seen.add(entry.id);
    unique.push(entry);
  }
  return unique;
}

function defaultCacheFileFor(encoder: EmbeddingEncoder): string | null {
  const env = process.env.DSH_MEMORY_EMBEDDING_CACHE?.trim();
  if (env !== undefined && env !== '') {
    if (env === 'off' || env === 'none' || env === 'memory')
      return null;
    return resolve(env);
  }
  const modelDir = (encoder as { modelDir?: unknown }).modelDir;
  const modelId = encoder.modelId;
  if (typeof modelDir === 'string' && modelDir !== '' && typeof modelId === 'string' && modelId !== '')
    return join(modelDir, '.vector-cache', `vectors-${modelId}.json`);
  return null;
}

// ---------------------------------------------------------------------------
// SemanticIndex
// ---------------------------------------------------------------------------

interface PreparedEntry {
  readonly id: string;
  readonly hash: string;
  readonly text: string;
}

interface MemoryRecord {
  readonly hash: string;
  readonly vector: Float32Array;
}

interface DiskRecord {
  readonly hash: string;
  readonly vector: Float32Array;
}

interface IndexBudget {
  readonly deadline: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

interface ProgressState {
  encoded: number;
  indexed: number;
}

export class SemanticIndex {
  readonly encoder: EmbeddingEncoder;
  readonly cacheFile: string | null;
  private readonly timeoutMs: number;
  private readonly buildTimeoutMs: number;
  private readonly chunkSize: number;
  private readonly maxEntries: number;
  private readonly logger: EmbeddingLogger | undefined;

  private readonly memory = new Map<string, MemoryRecord>();
  private readonly disk = new Map<string, DiskRecord>();
  private cacheLoaded = false;
  private cacheCorrupt = false;
  private cacheWriteFailed = false;
  private pendingSave = 0;
  private lastIndex: { readonly total: number; readonly indexed: number; readonly missing: number } | undefined;

  constructor(options: SemanticIndexOptions = {}) {
    this.encoder = options.encoder ?? new LocalEmbeddingEncoder(options);
    this.timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? 4000));
    this.buildTimeoutMs = Math.max(1, Math.floor(options.buildTimeoutMs ?? 180000));
    this.chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 32));
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? 6000));
    this.logger = options.logger;
    if (options.cacheFile === null) {
      this.cacheFile = null;
    } else if (typeof options.cacheFile === 'string' && options.cacheFile.trim() !== '') {
      this.cacheFile = resolve(options.cacheFile.trim());
    } else if (options.cacheFile === undefined) {
      this.cacheFile = defaultCacheFileFor(this.encoder);
    } else {
      this.cacheFile = null;
    }
  }

  private log(level: EmbeddingLogEvent['level'], event: string, message: string, data?: Record<string, unknown>): void {
    if (!this.logger)
      return;
    try {
      this.logger({ level, category: 'embedding', event, message, ...(data ? { data } : {}) });
    } catch {
      // 日志失败不影响索引/查询
    }
  }

  private get modelId(): string {
    return this.encoder.modelId ?? 'unknown';
  }

  private get dimHint(): number {
    const dim = this.encoder.dim;
    return typeof dim === 'number' && dim > 0 ? dim : 0;
  }

  // ---- 状态 --------------------------------------------------------------

  status(): SemanticIndexStatus {
    return {
      ...this.encoder.status(),
      cache: {
        memoryEntries: this.memory.size,
        diskEntries: this.disk.size,
        cacheFile: this.cacheFile,
        cacheLoaded: this.cacheLoaded,
        cacheCorrupt: this.cacheCorrupt,
        ...(this.lastIndex ? { lastIndex: this.lastIndex } : {}),
      },
    };
  }

  // ---- 缓存持久化 ----------------------------------------------------------

  private loadCache(): void {
    if (this.cacheLoaded)
      return;
    this.cacheLoaded = true;
    const file = this.cacheFile;
    if (file === null || !existsSync(file))
      return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
        version?: unknown; model?: unknown; dim?: unknown; entries?: unknown;
      };
      if (parsed === null || typeof parsed !== 'object' || parsed.version !== CACHE_FILE_VERSION
        || parsed.model !== this.modelId || parsed.entries === null || typeof parsed.entries !== 'object') {
        this.cacheCorrupt = true;
        this.log('warn', 'embedding.cache.mismatch', 'local embedding cache header mismatch; rebuilding', {
          cacheFile: file, expectedModel: this.modelId, foundModel: (parsed as { model?: unknown } | null)?.model ?? null,
        });
        return;
      }
      const hint = this.dimHint;
      if (hint > 0 && typeof parsed.dim === 'number' && parsed.dim !== hint) {
        this.cacheCorrupt = true;
        this.log('warn', 'embedding.cache.mismatch', `local embedding cache dimension mismatch (${parsed.dim} != ${hint}); rebuilding`, { cacheFile: file });
        return;
      }
      const fileDim = typeof parsed.dim === 'number' && parsed.dim > 0 ? parsed.dim : 0;
      let skipped = 0;
      for (const [id, raw] of Object.entries(parsed.entries as Record<string, unknown>)) {
        if (id === '' || raw === null || typeof raw !== 'object') {
          skipped += 1;
          continue;
        }
        const record = raw as { hash?: unknown; vector?: unknown };
        if (typeof record.hash !== 'string' || typeof record.vector !== 'string') {
          skipped += 1;
          continue;
        }
        const vector = decodeVector(record.vector);
        if (vector === null || (fileDim > 0 && vector.length !== fileDim) || (hint > 0 && vector.length !== hint)) {
          skipped += 1;
          continue;
        }
        this.disk.set(id, { hash: record.hash, vector });
      }
      if (skipped > 0) {
        this.cacheCorrupt = true;
        this.log('warn', 'embedding.cache.corrupt_entries', `skipped ${skipped} corrupt vector cache entries`, { cacheFile: file, skipped });
      }
    } catch (error) {
      this.cacheCorrupt = true;
      this.disk.clear();
      this.log('warn', 'embedding.cache.corrupt', `failed to read local embedding cache ${file}; rebuilding`, { cacheFile: file, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private persist(): void {
    const file = this.cacheFile;
    this.pendingSave = 0;
    if (file === null)
      return;
    const dim = this.dimHint || this.disk.values().next().value?.vector.length || 0;
    const entries: Record<string, { hash: string; vector: string }> = {};
    for (const [id, record] of this.disk)
      entries[id] = { hash: record.hash, vector: encodeVector(record.vector) };
    const payload = JSON.stringify({ version: CACHE_FILE_VERSION, model: this.modelId, dim, textVersion: EMBEDDING_TEXT_VERSION, entries });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(tmp, payload, 'utf8');
      renameSync(tmp, file);
      this.cacheWriteFailed = false;
    } catch (error) {
      try {
        if (existsSync(tmp))
          unlinkSync(tmp);
      } catch {
        // 清理临时文件失败忽略
      }
      if (!this.cacheWriteFailed) {
        this.cacheWriteFailed = true;
        this.log('warn', 'embedding.cache.persist_failed', `failed to persist local embedding cache ${file}; keeping in-memory vectors only`, {
          cacheFile: file, error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  // ---- 内存 LRU + 落盘 ------------------------------------------------------

  private putMemory(id: string, record: MemoryRecord): void {
    this.memory.delete(id);
    this.memory.set(id, record);
    while (this.memory.size > this.maxEntries) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined)
        break;
      this.memory.delete(oldest);
    }
  }

  private storeRecord(id: string, hash: string, vector: Float32Array): void {
    const record: MemoryRecord = { hash, vector };
    this.putMemory(id, record);
    if (this.cacheFile !== null)
      this.disk.set(id, { hash, vector });
  }

  private hasValidVector(id: string, hash: string, dim: number): boolean {
    const mem = this.memory.get(id);
    if (mem !== undefined && mem.hash === hash && (dim === 0 || mem.vector.length === dim))
      return true;
    const disk = this.disk.get(id);
    return disk !== undefined && disk.hash === hash && (dim === 0 || disk.vector.length === dim);
  }

  private lookupVector(id: string, hash: string, dim: number): Float32Array | null {
    const mem = this.memory.get(id);
    if (mem !== undefined && mem.hash === hash && (dim === 0 || mem.vector.length === dim)) {
      this.putMemory(id, mem); // LRU 触碰
      return mem.vector;
    }
    const disk = this.disk.get(id);
    if (disk !== undefined && disk.hash === hash && (dim === 0 || disk.vector.length === dim)) {
      this.putMemory(id, disk);
      return disk.vector;
    }
    return null;
  }

  private prepare(entries: readonly SemanticEntry[]): PreparedEntry[] {
    const modelId = this.modelId;
    return dedupeEntries(entries).map(entry => {
      const text = entryEmbeddingText(entry);
      return { id: entry.id, hash: entryContentHash(modelId, text), text };
    });
  }

  /**
   * 增量失效：`invalidate(id)` 删除单条缓存（移入回收站/删除/合并后调用）；`invalidate()` 清空全部。
   * 内容更新不需要手动调用——哈希变化会自动重算。
   */
  invalidate(id?: string): void {
    this.loadCache();
    if (id === undefined) {
      this.memory.clear();
      this.disk.clear();
      this.pendingSave = 0;
      if (this.cacheFile !== null)
        this.persist();
      return;
    }
    const removedMemory = this.memory.delete(id);
    const removedDisk = this.disk.delete(id);
    if (removedMemory || removedDisk) {
      this.pendingSave = 0;
      if (this.cacheFile !== null)
        this.persist();
    }
  }

  /** 保留 activeIds 内的缓存，剔除其余条目（库裁剪后调用）；返回剔除数量。 */
  prune(activeIds: Iterable<string>): number {
    this.loadCache();
    const keep = activeIds instanceof Set ? activeIds as ReadonlySet<string> : new Set<string>(activeIds);
    let removed = 0;
    for (const id of [...this.memory.keys()]) {
      if (!keep.has(id)) {
        this.memory.delete(id);
        removed += 1;
      }
    }
    for (const id of [...this.disk.keys()]) {
      if (!keep.has(id)) {
        this.disk.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.pendingSave = 0;
      if (this.cacheFile !== null)
        this.persist();
    }
    return removed;
  }

  // ---- 向量补齐 -------------------------------------------------------------

  private async ensureVectors(
    prepared: readonly PreparedEntry[],
    budget: IndexBudget,
    progress: ProgressState,
    onProgress?: SemanticBuildOptions['onProgress'],
  ): Promise<void> {
    const dim = this.dimHint;
    const missing = prepared.filter(item => !this.hasValidVector(item.id, item.hash, dim));
    progress.indexed = prepared.length - missing.length;
    if (missing.length === 0)
      return;
    try {
      for (let start = 0; start < missing.length; start += this.chunkSize) {
        if (budget.signal?.aborted)
          throw abortError();
        const remaining = budget.deadline - performance.now();
        if (remaining <= 0)
          throw budgetTimeout(budget.timeoutMs);
        const chunk = missing.slice(start, start + this.chunkSize);
        const pending = this.encoder.embed(chunk.map(item => item.text), {
          kind: 'passage',
          timeoutMs: Math.max(1, Math.ceil(remaining)),
          ...(budget.signal !== undefined ? { signal: budget.signal } : {}),
        });
        const vectors = await raceWithBudget(pending, budget.deadline, budget.timeoutMs, budget.signal);
        if (!Array.isArray(vectors) || vectors.length !== chunk.length)
          throw new EmbeddingUnavailableError('INFERENCE_FAILED', `encoder returned ${Array.isArray(vectors) ? vectors.length : 'invalid'} vectors for ${chunk.length} texts`);
        let vectorDim = dim;
        for (let i = 0; i < chunk.length; i++) {
          const rawVector = vectors[i] as Float32Array | ArrayLike<number> | undefined;
          if (rawVector === undefined)
            throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'encoder returned a missing vector');
          const vector = rawVector instanceof Float32Array ? rawVector : Float32Array.from(rawVector as ArrayLike<number>);
          if (!vector || vector.length === 0)
            throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'encoder returned an empty vector');
          if (vectorDim === 0)
            vectorDim = vector.length;
          else if (vector.length !== vectorDim)
            throw new EmbeddingUnavailableError('INFERENCE_FAILED', `embedding dimension mismatch: ${vector.length} != ${vectorDim}`);
          for (let d = 0; d < vector.length; d++) {
            if (!Number.isFinite(vector[d]!))
              throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'encoder returned a non-finite vector');
          }
          const item = chunk[i]!;
          this.storeRecord(item.id, item.hash, vector);
          progress.encoded += 1;
          progress.indexed += 1;
          this.pendingSave += 1;
        }
        if (this.pendingSave >= SAVE_EVERY_NEW_VECTORS)
          this.persist();
        if (onProgress !== undefined) {
          try {
            onProgress({ total: prepared.length, indexed: progress.indexed, encoded: progress.encoded });
          } catch {
            // 回调异常不影响索引
          }
        }
        if (start + this.chunkSize < missing.length)
          await yieldEventLoop();
      }
      if (this.pendingSave > 0)
        this.persist();
    } catch (error) {
      if (this.pendingSave > 0)
        this.persist();
      throw toEmbeddingError(error);
    }
  }

  // ---- 查询 -----------------------------------------------------------------

  /**
   * 语义查询：返回 `{id, similarity, lexical?, score}`，按 score 降序。
   * 不修改传入 entries，不读写真实库；失败时 reject `EmbeddingUnavailableError`（见 tryQuery 安全版）。
   */
  async query(entries: readonly SemanticEntry[], text: string, options: SemanticQueryOptions = {}): Promise<readonly SemanticCandidate[]> {
    const queryText = typeof text === 'string' ? text.trim() : '';
    const topK = Math.floor(options.topK ?? 8);
    if (queryText === '' || !Array.isArray(entries) || entries.length === 0 || !Number.isFinite(topK) || topK <= 0)
      return [];
    if (options.signal?.aborted)
      throw abortError();
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? this.timeoutMs));
    const deadline = performance.now() + timeoutMs;
    const prepared = this.prepare(entries);
    if (prepared.length === 0)
      return [];
    this.loadCache();
    const progress: ProgressState = { encoded: 0, indexed: 0 };
    try {
      await this.ensureVectors(prepared, { deadline, timeoutMs, ...(options.signal !== undefined ? { signal: options.signal } : {}) }, progress);
      if (options.signal?.aborted)
        throw abortError();
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw budgetTimeout(timeoutMs);
      const pending = this.encoder.embed([queryText], {
        kind: 'query',
        timeoutMs: Math.max(1, Math.ceil(remaining)),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      const vectors = await raceWithBudget(pending, deadline, timeoutMs, options.signal);
      const rawQuery = Array.isArray(vectors) ? vectors[0] : undefined;
      const queryVector = rawQuery instanceof Float32Array ? rawQuery : rawQuery !== undefined ? Float32Array.from(rawQuery as ArrayLike<number>) : undefined;
      if (!queryVector || queryVector.length === 0)
        throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'encoder returned no query vector');
      for (let d = 0; d < queryVector.length; d++) {
        if (!Number.isFinite(queryVector[d]!))
          throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'encoder returned a non-finite query vector');
      }
      const dim = queryVector.length;
      const lexicalEnabled = options.lexical !== undefined;
      const weight = clampUnit(options.lexicalWeight ?? 0.35);
      const minSimilarity = typeof options.minSimilarity === 'number' && Number.isFinite(options.minSimilarity) ? options.minSimilarity : -Infinity;
      const candidates: SemanticCandidate[] = [];
      let indexed = 0;
      for (const item of prepared) {
        const vector = this.lookupVector(item.id, item.hash, dim);
        if (vector === null)
          continue;
        indexed += 1;
        const similarity = cosine(queryVector, vector);
        if (similarity < minSimilarity)
          continue;
        if (lexicalEnabled) {
          const raw = readLexical(options.lexical!, item.id);
          const lexical = clampUnit(raw ?? 0);
          candidates.push({ id: item.id, similarity, lexical, score: (1 - weight) * similarity + weight * lexical });
        } else {
          candidates.push({ id: item.id, similarity, score: similarity });
        }
      }
      this.lastIndex = { total: prepared.length, indexed, missing: prepared.length - indexed };
      candidates.sort((a, b) => b.score - a.score || b.similarity - a.similarity || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return candidates.slice(0, topK);
    } catch (error) {
      throw toEmbeddingError(error);
    }
  }

  /** 安全查询：任何失败都收成 `{ok:false, degraded:true, error:{code,message}, candidates:[]}`，永不抛出。 */
  async tryQuery(entries: readonly SemanticEntry[], text: string, options: SemanticQueryOptions = {}): Promise<SemanticQueryOutcome> {
    try {
      const candidates = await this.query(entries, text, options);
      return { ok: true, candidates };
    } catch (error) {
      const failure = toEmbeddingError(error);
      this.log('warn', 'embedding.query.degraded', `semantic channel degraded (${failure.code}): ${failure.message}`, {
        code: failure.code, entries: Array.isArray(entries) ? entries.length : 0,
      });
      return { ok: false, candidates: [], degraded: true, error: { code: failure.code, message: failure.message } };
    }
  }

  // ---- 后台/批量构建 ----------------------------------------------------------

  /**
   * 增量构建向量索引（不写真实库、不改 entries）。缺失向量按 chunkSize 分批编码并周期性落盘。
   * 返回本次新增 encoded、复用 reused、已索引 indexed 与是否因预算 partial；仅 embedding 不可用
   * （除 TIMEOUT 外）会抛出带 code 的错误——TIMEOUT 以 partial:true 返回，便于后续续建。
   */
  async build(entries: readonly SemanticEntry[], options: SemanticBuildOptions = {}): Promise<SemanticBuildResult> {
    const started = performance.now();
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? this.buildTimeoutMs));
    const deadline = started + timeoutMs;
    const prepared = this.prepare(entries);
    this.loadCache();
    if (prepared.length === 0) {
      this.lastIndex = { total: 0, indexed: 0, missing: 0 };
      return { total: 0, indexed: 0, encoded: 0, reused: 0, durationMs: 0, partial: false };
    }
    const dim = this.dimHint;
    const before = prepared.filter(item => this.hasValidVector(item.id, item.hash, dim)).length;
    const progress: ProgressState = { encoded: 0, indexed: before };
    let partial = false;
    let failureCode: EmbeddingErrorCode | undefined;
    try {
      await this.ensureVectors(
        prepared,
        { deadline, timeoutMs, ...(options.signal !== undefined ? { signal: options.signal } : {}) },
        progress,
        options.onProgress,
      );
    } catch (error) {
      const failure = toEmbeddingError(error);
      if (failure.code === 'TIMEOUT') {
        partial = true;
        failureCode = 'TIMEOUT';
      } else {
        throw failure;
      }
    }
    const indexed = progress.indexed;
    this.lastIndex = { total: prepared.length, indexed, missing: prepared.length - indexed };
    const result: SemanticBuildResult = {
      total: prepared.length,
      indexed,
      encoded: progress.encoded,
      reused: before,
      durationMs: Math.round(performance.now() - started),
      partial,
    };
    this.log(partial ? 'warn' : 'info', 'embedding.index.built', `semantic index ${partial ? 'partially built' : 'built'}: ${indexed}/${prepared.length}`, {
      total: result.total, indexed: result.indexed, encoded: result.encoded, reused: result.reused, durationMs: result.durationMs,
      partial: result.partial, ...(failureCode !== undefined ? { reason: failureCode } : {}),
    });
    return result;
  }

  /** 预加载模型并预热（不构建索引）；返回状态。失败时 reject 带 code 的错误。 */
  async warmup(options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<SemanticIndexStatus> {
    try {
      if (this.encoder.warmup !== undefined) {
        await this.encoder.warmup(options);
        return this.status();
      }
      const vectors = await this.encoder.embed(['warmup'], { kind: 'passage', ...options });
      if (!Array.isArray(vectors) || vectors.length !== 1)
        throw new EmbeddingUnavailableError('INFERENCE_FAILED', 'encoder warmup failed');
      return this.status();
    } catch (error) {
      throw toEmbeddingError(error);
    }
  }

  /** 释放内存缓存并让编码器卸载 ONNX 会话（如需把 ~0.8GB 内存还给宿主）。 */
  async dispose(): Promise<void> {
    this.memory.clear();
    this.disk.clear();
    this.pendingSave = 0;
    this.cacheLoaded = false;
    try {
      await this.encoder.unload?.();
    } catch {
      // 卸载失败忽略
    }
  }
}

// ---------------------------------------------------------------------------
// 工厂与默认单例（供 associative/harness 动态接入）
// ---------------------------------------------------------------------------

export function createSemanticIndex(options: SemanticIndexOptions = {}): SemanticIndex {
  return new SemanticIndex(options);
}

let defaultIndex: SemanticIndex | null = null;

/** 进程级默认实例（按环境变量解析模型与缓存路径）；构造惰性，不加载模型。 */
export function getDefaultSemanticIndex(options: SemanticIndexOptions = {}): SemanticIndex {
  if (defaultIndex === null)
    defaultIndex = new SemanticIndex(options);
  return defaultIndex;
}

export function resetDefaultSemanticIndex(): void {
  const index = defaultIndex;
  defaultIndex = null;
  if (index !== null)
    void index.dispose().catch(() => undefined);
}

/** 使用默认实例查询；失败抛 EmbeddingUnavailableError。 */
export async function semanticQuery(entries: readonly SemanticEntry[], text: string, options: SemanticQueryOptions = {}): Promise<readonly SemanticCandidate[]> {
  return getDefaultSemanticIndex().query(entries, text, options);
}

/** 使用默认实例的安全查询；失败返回 degraded 结果。 */
export async function trySemanticQuery(entries: readonly SemanticEntry[], text: string, options: SemanticQueryOptions = {}): Promise<SemanticQueryOutcome> {
  return getDefaultSemanticIndex().tryQuery(entries, text, options);
}

export { DEFAULT_EMBEDDING_PROFILE };
