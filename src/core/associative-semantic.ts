/**
 * 本地向量增强的可选桥接层（2.6.0 有目的联想召回）。
 *
 * 约定（与 semantic-embedding 代理对齐）：
 * - 语义模块位于 `./semantic-index.ts`（编译后 `./semantic-index.js`），导出
 *   `createSemanticIndex()`；索引实例的 `tryQuery(entries, text, opts)` 永不抛错，
 *   返回 `{ ok: true, candidates }` 或 `{ ok: false, degraded: true, error: { code } }`；
 *   `status()` 同步返回 `{ state, cache: { diskEntries, ... } }`；`warmup()` / `build()` 负责
 *   后台加载模型与分批建向量索引。
 * - 本文件是**可选依赖**：动态按扩展名探测导入，模块不存在 / 模型未就绪 / 超时 / 抛错
 *   一律返回 `{ ok: false, degraded }`，绝不阻塞或打断确定性召回。
 * - 自动联想查询只对 **已 ready 且向量缓存覆盖当前库** 的索引发起（热查询 ~17ms，
 *   600ms 预算足够）；模型未加载或缓存不足时立刻降级为确定性路径。预热/建缓存由宿主
 *   在启动后台调用 `warmupAssociativeSemantic(entries)`（recall-source 的插件挂载会做一次
 *   非测试环境下的后台预热），不在 pre-step 临界路径里加载 568MB 模型。
 * - 不使用任何静态 `import type` 引用语义模块，保证 dist 自检不产生悬空声明引用。
 */

export interface SemanticQueryEntry {
  readonly id: string;
  readonly topic: string;
  readonly summary: string;
  readonly tags?: readonly string[];
}

export interface SemanticCandidateSignal {
  readonly id: string;
  /** 余弦相似度（-1..1，0 表示无关/缺失）；调用方按校准阈值过滤。 */
  readonly similarity: number;
  readonly score?: number;
}

export interface SemanticQuerySignal {
  readonly ok: boolean;
  readonly candidates: readonly SemanticCandidateSignal[];
  /** 降级原因码（MODEL_MISSING / TIMEOUT / NOT_READY:idle / MODULE_MISSING / …）。ok=false 时必有。 */
  readonly degraded?: string;
  readonly durationMs?: number;
}

export interface SemanticBridgeOptions {
  readonly timeoutMs?: number;
  readonly topK?: number;
  readonly minSimilarity?: number;
  readonly signal?: AbortSignal;
}

export type SemanticQueryFn = (
  entries: readonly SemanticQueryEntry[],
  text: string,
  options: SemanticBridgeOptions,
) => Promise<SemanticQuerySignal>;

export interface SemanticWarmupResult {
  readonly ok: boolean;
  readonly state?: string;
  readonly degraded?: string;
  readonly indexed?: number;
  readonly total?: number;
  readonly durationMs?: number;
}

/** 自动联想路径的默认超时：交互级延迟优先（热查询实测 ~17ms）。 */
export const DEFAULT_SEMANTIC_TIMEOUT_MS = 600;
/** 失败后退避时长，避免异常情况下每轮重复尝试。 */
export const SEMANTIC_COOLDOWN_MS = 30_000;
/** 未就绪类错误退避更久：模型/运行时缺失通常不会在同一分钟内变化。 */
export const SEMANTIC_MISSING_COOLDOWN_MS = 5 * 60_000;

interface SemanticIndexLike {
  tryQuery?: (
    entries: readonly SemanticQueryEntry[],
    text: string,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  status?: () => {
    readonly state?: unknown; readonly degraded?: unknown; readonly lastError?: unknown;
    readonly cache?: { readonly diskEntries?: unknown; readonly memoryEntries?: unknown };
  };
  warmup?: (options?: { readonly timeoutMs?: number }) => Promise<unknown>;
  build?: (entries: readonly SemanticQueryEntry[], options?: { readonly timeoutMs?: number }) => Promise<unknown>;
  invalidate?: (id?: string) => void;
}

interface BridgeState {
  modulePromise: Promise<Record<string, unknown> | null> | null;
  index: SemanticIndexLike | null;
  indexFailed: boolean;
  cooldownUntil: number;
  lastDegraded: string | null;
}

const state: BridgeState = {
  modulePromise: null,
  index: null,
  indexFailed: false,
  cooldownUntil: 0,
  lastDegraded: null,
};

/** 测试用：清空桥接单例与退避状态。 */
export function resetAssociativeSemanticBridge(): void {
  state.modulePromise = null;
  state.index = null;
  state.indexFailed = false;
  state.cooldownUntil = 0;
  state.lastDegraded = null;
}

/** 只读状态（供遥测/诊断）：不触发加载。 */
export function associativeSemanticStatus(): { readonly ready: boolean; readonly lastDegraded: string | null } {
  return { ready: state.index !== null && state.indexFailed === false, lastDegraded: state.lastDegraded };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function errorCodeOf(error: unknown): string {
  if (isRecord(error) && typeof error.code === 'string' && error.code !== '')
    return error.code;
  return 'ERROR';
}

function isMissingModule(error: unknown): boolean {
  if (!isRecord(error))
    return false;
  const code = typeof error.code === 'string' ? error.code : '';
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || code === 'ERR_UNSUPPORTED_DIR_IMPORT';
}

/** 按当前运行形态（src/*.ts 直跑 / dist/*.js 构建产物）尝试导入语义模块。 */
async function loadSemanticModule(): Promise<Record<string, unknown> | null> {
  const isTs = import.meta.url.endsWith('.ts');
  const specifiers = isTs
    ? ['./semantic-index.ts', './semantic-index.js']
    : ['./semantic-index.js'];
  for (const specifier of specifiers) {
    try {
      const loaded: unknown = await import(/* @vite-ignore */ specifier);
      if (isRecord(loaded))
        return loaded;
    }
    catch (error) {
      if (isMissingModule(error))
        continue;
      return null;
    }
  }
  return null;
}

function factoryOf(module: Record<string, unknown>): (() => SemanticIndexLike) | null {
  const direct = module.createSemanticIndex;
  if (typeof direct === 'function')
    return direct as () => SemanticIndexLike;
  const fallback = module.default;
  if (typeof fallback === 'function')
    return fallback as () => SemanticIndexLike;
  if (isRecord(fallback) && typeof fallback.createSemanticIndex === 'function')
    return fallback.createSemanticIndex as () => SemanticIndexLike;
  return null;
}

/** 加载模块并惰性构造索引；失败返回原因码。 */
async function ensureIndex(): Promise<{ readonly index: SemanticIndexLike | null; readonly error: string | null }> {
  let module: Record<string, unknown> | null;
  try {
    if (state.modulePromise === null)
      state.modulePromise = loadSemanticModule().catch(() => null);
    module = await state.modulePromise;
  }
  catch {
    module = null;
  }
  if (module === null)
    return { index: null, error: 'MODULE_MISSING' };
  if (state.index === null) {
    if (state.indexFailed)
      return { index: null, error: 'LOAD_FAILED' };
    const factory = factoryOf(module);
    if (factory === null)
      return { index: null, error: 'CONTRACT_MISMATCH' };
    try {
      state.index = factory();
    }
    catch {
      state.indexFailed = true;
      return { index: null, error: 'LOAD_FAILED' };
    }
  }
  const index = state.index;
  if (index === null || typeof index.tryQuery !== 'function')
    return { index: null, error: 'CONTRACT_MISMATCH' };
  return { index, error: null };
}

function normaliseCandidates(raw: unknown): SemanticCandidateSignal[] {
  if (!Array.isArray(raw))
    return [];
  const out: SemanticCandidateSignal[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item))
      continue;
    const id = item.id;
    const similarity = item.similarity;
    if (typeof id !== 'string' || id === '' || seen.has(id))
      continue;
    if (typeof similarity !== 'number' || !Number.isFinite(similarity))
      continue;
    seen.add(id);
    const score = typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : undefined;
    out.push(score === undefined ? { id, similarity } : { id, similarity, score });
  }
  return out;
}

function enterCooldown(code: string, nowMs: number): SemanticQuerySignal {
  state.lastDegraded = code;
  const missing = code === 'MODEL_MISSING' || code === 'RUNTIME_MISSING' || code === 'MODULE_MISSING'
    || code === 'CONTRACT_MISMATCH' || code === 'DISABLED';
  state.cooldownUntil = nowMs + (missing ? SEMANTIC_MISSING_COOLDOWN_MS : SEMANTIC_COOLDOWN_MS);
  return { ok: false, candidates: [], degraded: code };
}

function timeoutOf(options: SemanticBridgeOptions): number {
  const env = typeof process !== 'undefined' ? process.env.DSH_MEMORY_ASSOC_SEMANTIC_TIMEOUT_MS : undefined;
  const envValue = env !== undefined && env !== '' ? Number(env) : NaN;
  const raw = options.timeoutMs ?? (Number.isFinite(envValue) && envValue > 0 ? envValue : DEFAULT_SEMANTIC_TIMEOUT_MS);
  if (!Number.isFinite(raw))
    return DEFAULT_SEMANTIC_TIMEOUT_MS;
  return Math.min(15_000, Math.max(50, Math.floor(raw)));
}

function topKOf(options: SemanticBridgeOptions): number {
  const raw = options.topK ?? 16;
  if (!Number.isFinite(raw))
    return 16;
  return Math.min(256, Math.max(1, Math.floor(raw)));
}

function stateOf(index: SemanticIndexLike): string | null {
  if (typeof index.status !== 'function')
    return null;
  try {
    const status = index.status();
    if (isRecord(status) && typeof status.state === 'string')
      return status.state;
  }
  catch {
    // ignore
  }
  return null;
}

function lastErrorCodeOf(index: SemanticIndexLike): string | null {
  if (typeof index.status !== 'function')
    return null;
  try {
    const status = index.status();
    if (isRecord(status) && isRecord(status.lastError) && typeof status.lastError.code === 'string')
      return status.lastError.code;
  }
  catch {
    // ignore
  }
  return null;
}

function diskEntryCount(index: SemanticIndexLike): number | null {
  if (typeof index.status !== 'function')
    return null;
  try {
    const status = index.status();
    if (!isRecord(status) || !isRecord(status.cache))
      return null;
    const disk = status.cache.diskEntries;
    return typeof disk === 'number' && Number.isFinite(disk) ? disk : null;
  }
  catch {
    return null;
  }
}

/**
 * 宿主启动时的后台预热/建缓存（幂等、永不抛错；应在插件挂载时 fire-and-forget 调用）：
 * 1) warmup 预加载模型；2) 若向量缓存覆盖不足则后台分批 build（不写库、不改 entries）。
 * 构建期间自动联想走确定性路径；完成后下一轮自然启用语义增强。
 */
export async function warmupAssociativeSemantic(entries: readonly SemanticQueryEntry[] = []): Promise<SemanticWarmupResult> {
  const started = Date.now();
  const { index, error } = await ensureIndex();
  if (index === null || error !== null) {
    state.lastDegraded = error ?? 'CONTRACT_MISMATCH';
    return { ok: false, degraded: state.lastDegraded, durationMs: Date.now() - started };
  }
  try {
    if (typeof index.warmup === 'function')
      await index.warmup({ timeoutMs: 20_000 });
    const stateName = stateOf(index);
    if (stateName !== null && stateName !== 'ready') {
      const code = lastErrorCodeOf(index) ?? `NOT_READY:${stateName}`;
      state.lastDegraded = code;
      return { ok: false, state: stateName, degraded: code, durationMs: Date.now() - started };
    }
    let indexed: number | undefined;
    let total: number | undefined;
    const safeEntries = Array.isArray(entries) ? entries : [];
    const diskEntries = diskEntryCount(index);
    if (safeEntries.length > 0 && diskEntries !== null && typeof index.build === 'function' && diskEntries < safeEntries.length) {
      const built = await index.build(safeEntries, { timeoutMs: 600_000 });
      if (isRecord(built)) {
        if (typeof built.indexed === 'number' && Number.isFinite(built.indexed))
          indexed = built.indexed;
        if (typeof built.total === 'number' && Number.isFinite(built.total))
          total = built.total;
      }
    }
    state.lastDegraded = null;
    state.cooldownUntil = 0;
    return {
      ok: true, state: stateName ?? 'ready', durationMs: Date.now() - started,
      ...(indexed === undefined ? {} : { indexed }),
      ...(total === undefined ? {} : { total }),
    };
  }
  catch (error) {
    const code = errorCodeOf(error);
    state.lastDegraded = code;
    state.cooldownUntil = Date.now() + (code === 'MODEL_MISSING' || code === 'RUNTIME_MISSING' || code === 'DISABLED'
      ? SEMANTIC_MISSING_COOLDOWN_MS : SEMANTIC_COOLDOWN_MS);
    return { ok: false, degraded: code, durationMs: Date.now() - started };
  }
}

/**
 * 默认语义查询端口：动态加载本地语义索引并执行有界查询。
 * 永不 reject；任何失败/未就绪都收成 `{ ok: false, candidates: [], degraded: code }`。
 */
export const defaultSemanticQuery: SemanticQueryFn = async (entries, text, options) => {
  if (entries.length === 0 || text.trim() === '')
    return { ok: false, candidates: [], degraded: 'EMPTY_INPUT' };
  if (options.signal?.aborted === true)
    return { ok: false, candidates: [], degraded: 'ABORTED' };
  const started = Date.now();
  if (started < state.cooldownUntil)
    return { ok: false, candidates: [], degraded: state.lastDegraded ?? 'COOLDOWN' };

  const { index, error } = await ensureIndex();
  if (index === null || error !== null)
    return enterCooldown(error ?? 'CONTRACT_MISMATCH', started);

  // 只查询已经 ready 的索引；未预热不在这里加载模型（由 warmupAssociativeSemantic 后台负责）。
  const semanticState = stateOf(index);
  if (semanticState !== null && semanticState !== 'ready') {
    state.lastDegraded = semanticState === 'degraded' ? (lastErrorCodeOf(index) ?? 'DEGRADED') : `NOT_READY:${semanticState}`;
    return { ok: false, candidates: [], degraded: state.lastDegraded };
  }
  // 向量缓存覆盖不足：立刻降级（后台 build 未完成或尚未启动），避免每轮都卡在补齐向量上。
  const diskEntries = diskEntryCount(index);
  if (diskEntries !== null && diskEntries < entries.length) {
    state.lastDegraded = 'NOT_READY:BUILDING';
    return { ok: false, candidates: [], degraded: 'NOT_READY:BUILDING' };
  }

  const timeoutMs = timeoutOf(options);
  const request: Record<string, unknown> = {
    topK: topKOf(options),
    minSimilarity: options.minSimilarity ?? 0,
    timeoutMs,
  };
  if (options.signal !== undefined)
    request.signal = options.signal;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let outerTimedOut = false;
  try {
    const guard = new Promise<'outer-timeout'>((resolve) => {
      timer = setTimeout(() => {
        outerTimedOut = true;
        resolve('outer-timeout');
      }, timeoutMs + 300);
      if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof timer.unref === 'function')
        timer.unref();
    });
    const result = await Promise.race([index.tryQuery!(entries, text, request), guard]);
    if (timer !== undefined)
      clearTimeout(timer);
    if (result === 'outer-timeout' || outerTimedOut)
      return enterCooldown('TIMEOUT', started);
    if (!isRecord(result))
      return enterCooldown('CONTRACT_MISMATCH', started);
    if (result.ok === false) {
      const failure = result.error;
      const code = isRecord(failure) && typeof failure.code === 'string' && failure.code !== '' ? failure.code : 'DEGRADED';
      return enterCooldown(code, started);
    }
    if (result.ok !== true)
      return enterCooldown('CONTRACT_MISMATCH', started);
    const candidates = normaliseCandidates(result.candidates);
    state.lastDegraded = null;
    return { ok: true, candidates, durationMs: Date.now() - started };
  }
  catch (error) {
    if (timer !== undefined)
      clearTimeout(timer);
    if (outerTimedOut)
      return enterCooldown('TIMEOUT', started);
    return enterCooldown(errorCodeOf(error), started);
  }
};
