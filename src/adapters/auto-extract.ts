/**
 * 自动提取：对话空闲一段时间后，用宿主模型扫一遍，把值得记的候选写进 inbox。
 *
 * 设计要点：
 * - 只在空闲后跑，不进对话路径，不拖慢响应
 * - 按会话分开缓冲，两段对话不会混成一份摘要
 * - 只收真实的用户发言与助手回复；召回注入的记忆、工具结果、系统提示都不算对话内容
 * - 已提取过的消息用「水位」跳过，重启后不会把同一段对话再提一遍
 * - 候选先进 inbox 等用户确认；auto_confirm 打开时直接写正式库
 * - 模型不可用、调用失败、解析失败一律静默降级并记日志；同一轮失败最多重试 3 次
 */
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appendInbox, pruneInbox, readInbox } from '../storage/inbox.ts';
import { assertRootWritable, assertWithin } from '../storage/paths.ts';
import { readIndex } from '../storage/repository.ts';
import {
  buildExtractPrompt,
  dedupeAgainst,
  filterCandidates,
  parseExtractOutputStrict,
  renderTranscript,
  toRememberCandidate,
} from '../core/extract-rules.ts';

const MAX_BUFFERED = 240;
const SWEEP_INTERVAL_MS = 60_000;
const MAX_ATTEMPTS = 3;
const MAX_SEEN_IDS = 2000;
const MAX_SESSIONS = 50;
const STATE_FILE = '.extract.json';
const MODEL_TIMEOUT_MS = 90_000;
/**
 * 提取调用的 token 预算。
 *
 * 1800 在带推理的模型上不够：实测 2026-12-08 有一轮把 1800 全花在 reasoning-delta 上，
 * 正文一个字没出，finish 是 max-tokens，于是候选恒为 0、水位空转。
 * 预算按「推理 + JSON 正文」两段给足，并留出余量。
 * 1.11.0 起 8192 -> 16384：一次长会话可能产出十几条候选，8192 在推理型模型上仍会截断。
 */
const MODEL_MAX_TOKENS = 16384;

export interface ConversationMessage {
  readonly id: string;
  readonly role: string;
  readonly content?: readonly unknown[];
  readonly source?: { readonly kind?: string };
}

export interface ExtractTarget {
  readonly provider: string;
  readonly model: string;
}

export interface LlmStreamLike {
  stream(options: Record<string, unknown>): AsyncIterable<Record<string, unknown>>;
}

export interface AutoExtractOptions {
  readonly root: string;
  readonly config?: Record<string, unknown>;
  readonly llm?: LlmStreamLike;
  readonly resolveModel?: () => ExtractTarget | undefined;
  /**
   * 直写正式库的回调（宿主注入 rememberCandidate）。
   * 返回值契约：{ kind?: 'created' | 'updated' | 'duplicate' | 'deferred' | 'rejected'; id?: string | null }。
   * - created / updated：计入 saved（updated 会按最新值覆盖同 key 的旧记忆，即 D1）；
   * - duplicate / deferred：计入跳过（deferred 表示进 pending 队列稍后重放）；
   * - rejected（如 pending 队列满 pending_full）或缺 kind：视为本次写入失败，保留缓冲重试；
   * - 抛出异常：同上，写入失败，保留缓冲重试。
   * 缺省时按「调用即成功」处理（兼容只记数的旧测试替身）。
   */
  readonly saveCandidate?: (
    candidate: ExtractCandidateInput,
    meta: { sessionId: string; at: string; runId?: string },
  ) => Promise<unknown>;
  readonly log?: {
    debug?(message: string, data?: unknown): void;
    info?(message: string, data?: unknown): void;
    warn?(message: string, data?: unknown): void;
    error?(message: string, data?: unknown): void;
  };
  readonly now?: () => string;
}

export interface ExtractCandidateInput {
  readonly topic: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly confidence: string;
  readonly reason?: string;
}

export interface ExtractResult {
  readonly sessionId: string;
  /**
   * `truncated`：被 max-tokens 截断；
   * `invalid-output`：模型输出里找不到合法 JSON 数组（或模型没输出）。
   * `model-error`：模型流以 error/aborted 结束（如提供方不支持请求参数、超时）。
   * 三者都属于模型本轮没给出可用结果：保留缓冲、计入 3 次上限后放弃本轮，期间不推进水位。
   */
  readonly skipped?: 'busy' | 'too-few' | 'no-text' | 'idle' | 'empty' | 'no-output' | 'truncated' | 'invalid-output' | 'model-error';
  readonly written?: number;
  readonly saved?: number;
  readonly candidates?: number;
  readonly error?: true;
}

export interface AutoExtractor {
  recordBatch(sessionId: string, messages: readonly ConversationMessage[]): { added: number; counted: number };
  record(sessionId: string, message: ConversationMessage): { added: number; counted: number };
  extractSession(sessionId: string, options?: { force?: boolean }): Promise<ExtractResult>;
  flush(options?: { force?: boolean }): Promise<ExtractResult[]>;
  start(): void;
  dispose(): void;
  status(): Array<{ sessionId: string; buffered: number; activity: number; watermark: string | null; lastActivityAt: number }>;
}

/** 锁记录允许的 runId 最大长度（与 storage/lock.ts 的 RUN_ID 保持一致）。 */
const RUN_ID_MAX = 128;

/**
 * 为自动提取生成的入库写入构造安全的 runId。
 *
 * 短的 sessionId 保持旧格式 `auto-extract-<at>-<sessionId>`（非法字符替换为 `-`）；
 * 超长时截断前缀并用完整原串的 sha256 摘要补足，保证不超过锁记录上限且不同长会话不碰撞。
 */
export function autoExtractRunId(at: string, sessionId: string): string {
  const raw = `auto-extract-${String(at ?? '')}-${String(sessionId ?? '')}`.replace(/[^A-Za-z0-9_.-]/g, '-');
  if (raw.length <= RUN_ID_MAX) return raw;
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24);
  return `${raw.slice(0, RUN_ID_MAX - digest.length - 1)}-${digest}`;
}

/** 宿主流式 chunk：字段由宿主协议决定，这里只按名字取值。 */
type Chunk = Record<string, unknown>;

/** 缓冲里的消息：原样保存宿主的 role/content，供 `renderTranscript` 重放。 */
type BufferedMessage = {
  readonly id: string;
  readonly role: string;
  readonly content: readonly unknown[] | undefined;
};

/** `finish` chunk 里与失败原因相关的字段。 */
interface FinishReason {
  readonly kind?: string;
  readonly failure?: { readonly code?: string; readonly message?: string } | null;
}

interface ModelReply {
  readonly text: string;
  readonly finish?: Chunk | null;
  readonly missed?: string;
  readonly kinds?: Record<string, number>;
  readonly target?: ExtractTarget;
}

interface SessionState {
  buffer: BufferedMessage[];
  ids: Set<string>;
  activity: number;
  lastSeen: string | null;
  watermark: string | null;
  lastActivityAt: number;
  lastExtractAt?: string | null;
  attempts: number;
  running: boolean;
  /** 本会话有尚未落盘的水位/状态（commit 或放弃之后置位，persist 成功后清除）。 */
  dirty?: boolean;
}

/** 完整日志契约：调用点无条件调用，缺方法时由空实现兜底。 */
type Logger = {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
};

/** 只读不写：读取已持久化的会话状态；文件不存在或损坏时返回空表（水位退化到 null，最多重提一轮）。 */
function readStateSync(root: string): { sessions: Record<string, unknown> } {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8'));
    const record = parsed as { sessions?: unknown } | null;
    if (record !== null && typeof record === 'object' && record.sessions && typeof record.sessions === 'object'
      && !Array.isArray(record.sessions)) {
      return { sessions: record.sessions as Record<string, unknown> };
    }
  }
  catch {
    // 没有状态文件，或文件坏了：从空状态开始，最多重提一轮
  }
  return { sessions: {} };
}

/** 从持久化状态里取某个会话的水位；没有记录（或字段非字符串）为 null。 */
function persistedWatermark(root: string, sessionId: string): string | null {
  const sessions = readStateSync(root).sessions;
  const persisted = sessions[sessionId];
  if (persisted && typeof persisted === 'object') {
    const watermark = (persisted as { watermark?: unknown }).watermark;
    if (typeof watermark === 'string') return watermark;
  }
  return null;
}

/** 持久化前的兜底：目录可能存在也可能不存在，不存在就先建。 */
function ensureDirSync(root: string): void {
  try {
    mkdirSync(root, { recursive: true });
  }
  catch {
    // 建不出来就让后面的写失败，由持久化兜底吞掉
  }
}

function textOf(message: ConversationMessage): string {
  const content = Array.isArray(message.content) ? message.content : [];
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim();
}

/** 可记录的发言：真实用户输入，或助手回复；召回注入的记忆不是对话内容。 */
export function isRecordableMessage(message: ConversationMessage | null | undefined): boolean {
  if (!message || typeof message.id !== 'string' || message.id === '') return false;
  const role = message.role;
  const kind = message.source && message.source.kind;
  if (role === 'user' && kind === 'user') return true;
  if (role === 'assistant' && kind === 'model') return true;
  return false;
}

function readChunkText(chunk: Chunk): string {
  if (!chunk || typeof chunk !== 'object') return '';
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') return chunk.text;
  const block = chunk.block as Chunk | undefined;
  if (chunk.type === 'block-end' && block && block.type === 'text' && typeof block.text === 'string') {
    return block.text;
  }
  return '';
}

export function createAutoExtractor(options: AutoExtractOptions): AutoExtractor {
  const root = options.root;
  const config = options.config ?? {};
  const log = (options.log ?? { debug() { }, info() { }, warn() { }, error() { } }) as Logger;
  const clock = options.now ?? (() => new Date().toISOString());
  const resolveModel = options.resolveModel ?? (() => undefined);
  const llm = options.llm;
  const saveCandidate = options.saveCandidate;

  const idleMs = Math.max(1, Number(config.extract_idle_minutes ?? 10)) * 60_000;
  const minMessages = Math.max(2, Number(config.extract_min_messages ?? 6));
  const maxCandidates = Math.max(1, Number(config.extract_max_candidates ?? 5));
  // D1：auto_confirm 缺省即直写正式库（允许同 key 更新覆盖）；仅显式 false 才走 inbox 待确认。
  const autoConfirm = config.auto_confirm !== false;

  const stored = readStateSync(root);
  const sessions = new Map<string, SessionState>();
  const allowUnsafeRoot = config.allow_unsafe_root === true;
  let timer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  /**
   * D4 写入门控：.extract.json 与 inbox 写入前都要过根目录策略（同步/网络/映射盘默认拒写，
   * 除非显式 allow_unsafe_root），并保证目标路径落在 root 之内。
   */
  function assertExtractWritable(relative?: string): string | null {
    try {
      assertRootWritable(root, { allowUnsafe: allowUnsafeRoot });
      return relative === undefined ? null : assertWithin(root, relative);
    }
    catch (error) {
      log.warn('自动提取：记忆根目录不满足写入策略，跳过写盘', {
        message: (error as { message?: string } | null)?.message || String(error),
      });
      return null;
    }
  }

  /**
   * 取（必要时创建）某个会话的状态。
   *
   * 水位：首次出现时用启动时读到的持久化快照；若该会话曾在内存里被驱逐（>50 个会话）后再次出现，
   * 则重新读盘取最新水位——启动旧快照里的 watermark 可能已过期。
   */
  function sessionOf(sessionId: string | null | undefined): SessionState {
    const key = typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'default';
    const existing = sessions.get(key);
    if (existing !== undefined) return existing;
    const persisted = stored.sessions[key];
    const snapshotWatermark = persisted && typeof persisted === 'object'
      ? (persisted as { watermark?: unknown }).watermark
      : undefined;
    const state: SessionState = {
      buffer: [],
      ids: new Set(),
      activity: 0,
      lastSeen: null,
      // 不在内存表里的会话（首次出现或 >50 被驱逐后重现）：优先取盘上最新水位，
      // 盘上没有或读不到时再回退到启动快照，避免用过期水位漏收新消息或重提旧消息。
      watermark: persistedWatermark(root, key) ?? (typeof snapshotWatermark === 'string' ? snapshotWatermark : null),
      lastActivityAt: Date.now(),
      attempts: 0,
      running: false,
    };
    sessions.set(key, state);
    // 会话表无上限增长会拖慢状态读写，只留最近的一批。
    if (sessions.size > MAX_SESSIONS) {
      for (const oldest of [...sessions.keys()]) {
        if (sessions.size <= MAX_SESSIONS) break;
        if (oldest === key) continue;
        sessions.delete(oldest);
      }
    }
    return state;
  }

  function persist(): void {
    const out: Record<string, { watermark: string | null; lastExtractAt: string | null }> = {};
    for (const [id, state] of sessions) {
      out[id] = {
        watermark: state.watermark,
        lastExtractAt: state.lastExtractAt ?? null,
      };
    }
    // 状态文件很小，同步写换来确定性：异步写会和进程退出/测试清理赛跑。
    // L4：先写同目录临时文件并落盘，再 rename 原子替换，避免写到一半崩溃/被杀留下半截 JSON。
    if (assertExtractWritable(STATE_FILE) === null) return;
    ensureDirSync(root);
    const target = join(root, STATE_FILE);
    const temporary = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    let fd: number | null = null;
    try {
      fd = openSync(temporary, 'wx');
      writeFileSync(fd, JSON.stringify({ sessions: out }), 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(temporary, target);
    }
    catch {
      if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
      try { rmSync(temporary, { force: true }); } catch { /* ignore */ }
      // 写不进去就退回「下次重提一轮」，不能因此让提取失败
    }
  }

  /**
   * 把消息加进某个会话的缓冲。
   *
   * 两种计数：
   * - activity：用户发言与助手消息（含只带工具调用的那一步），用来判断「聊得够不够」；
   * - buffer：其中真的带文字的那些，用来拼摘要给模型。
   * 同一 id 只处理一次；召回注入、工具结果、系统提示都不算对话。
   */
  function recordBatch(sessionId: string, messages: readonly ConversationMessage[]): { added: number; counted: number } {
    if (disposed || !Array.isArray(messages) || messages.length === 0) return { added: 0 } as unknown as { added: number; counted: number };
    const state = sessionOf(sessionId);
    let list: readonly ConversationMessage[] = messages;
    if (state.watermark !== null) {
      const at = list.findIndex(message => message && message.id === state.watermark);
      // 水位还在历史里：只收它之后的；被压缩掉了（at < 0）就整段当作新的，靠去重兜底。
      if (at >= 0) list = list.slice(at + 1);
    }
    let added = 0;
    let counted = 0;
    for (const message of list) {
      if (!message || typeof message.id !== 'string' || message.id === '') continue;
      if (!isRecordableMessage(message)) continue;
      if (state.ids.has(message.id)) continue;
      state.ids.add(message.id);
      state.activity += 1;
      counted += 1;
      const text = textOf(message);
      if (text === '') continue;
      state.buffer.push({ id: message.id, role: message.role, content: message.content });
      added += 1;
    }
    if (list.length > 0) state.lastSeen = list[list.length - 1]!.id ?? state.lastSeen;
    if (counted > 0) {
      state.lastActivityAt = Date.now();
      state.attempts = 0;
    }
    if (state.buffer.length > MAX_BUFFERED) {
      state.buffer = state.buffer.slice(-MAX_BUFFERED);
    }
    if (state.ids.size > MAX_SEEN_IDS) {
      // 只需防重，旧的 id 可以丢；丢掉的 id 万一再来一次，会靠主题去重兜底。
      const keep = [...state.ids].slice(-MAX_SEEN_IDS);
      state.ids = new Set(keep);
    }
    return { added, counted };
  }

  async function callModel(prompt: string): Promise<ModelReply> {
    if (!llm || typeof llm.stream !== 'function') return { text: '', missed: 'no-llm' };
    const target = resolveModel();
    if (!target || !target.provider || !target.model) return { text: '', missed: 'no-model' };
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(MODEL_TIMEOUT_MS)
      : undefined;
    let text = '';
    let finish: Chunk | null = null;
    const kinds: Record<string, number> = {};
    const stream = llm.stream({
      provider: target.provider,
      model: target.model,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: MODEL_MAX_TOKENS,
      temperature: 0.2,
      ...(signal === undefined ? {} : { signal }),
    });
    for await (const chunk of stream) {
      if (!chunk) continue;
      if (chunk.type === 'finish') {
        finish = chunk;
        break;
      }
      kinds[chunk.type as string] = (kinds[chunk.type as string] ?? 0) + 1;
      text += readChunkText(chunk);
    }
    return { text, finish, kinds, target };
  }

  /** 模型没给正文时把「为什么」写进日志：光有一条「无输出」没法排查。 */
  function logModelReply(reply: ModelReply, sessionId: string, message: string): void {
    const reason = reply.finish && (reply.finish.reason as FinishReason | undefined);
    const failure = reason && reason.failure;
    const data = {
      sessionId,
      provider: reply.target && reply.target.provider,
      model: reply.target && reply.target.model,
      finish: reason ? reason.kind : (reply.missed ?? 'none'),
      chunks: reply.kinds ?? {},
      ...(failure ? { code: failure.code, failure: failure.message } : {}),
    };
    if (reply.missed || (reason && reason.kind === 'error')) log.warn(message, data);
    else log.debug(message, data);
  }

  /**
   * 提取成功（或放弃本轮）后，把快照里的消息从缓冲拿掉，并把水位推到快照末尾。
   *
   * `coveredActivity` 是快照开始时已经计入的 activity：只扣这么多。
   * 等待模型期间新来的消息没有落在快照/水位里，它们的 activity 必须保留，
   * 否则水位推进后新消息虽在缓冲里，却因 activity 被清零而永远达不到提取门槛。
   */
  function commit(
    state: SessionState,
    snapshot: readonly BufferedMessage[],
    lastId: string | null,
    coveredActivity: number,
  ): void {
    if (lastId) {
      state.watermark = lastId;
      state.lastExtractAt = clock();
    }
    const gone = new Set(snapshot.map(message => message.id));
    state.buffer = state.buffer.filter(message => !gone.has(message.id));
    state.activity = Math.max(0, state.activity - Math.max(0, coveredActivity));
    // commit 之后状态必须落盘，否则被驱逐/重启会从盘上读回旧水位重复提取。
    persist();
  }

  /**
   * 模型调用失败 / 被 max-tokens 截断 / 输出无法解析成 JSON 数组：
   * 保留快照缓冲和 activity，不推进水位；计入 3 次上限，达到上限才放弃本轮（推进水位并清缓冲），
   * 避免对同一段对话无休止地烧模型调用。
   */
  function retryLater(
    state: SessionState,
    snapshot: readonly BufferedMessage[],
    lastId: string | null,
    coveredActivity: number,
    sessionId: string,
    reason: 'truncated' | 'invalid-output' | 'model-error',
    detail: string,
  ): ExtractResult {
    state.attempts += 1;
    log.warn(detail, { sessionId, attempts: state.attempts, messages: snapshot.length });
    if (state.attempts >= MAX_ATTEMPTS) {
      log.warn('自动提取：连续得不到可用结果，放弃本轮', { sessionId, attempts: state.attempts, reason });
      commit(state, snapshot, lastId, coveredActivity);
      state.attempts = 0;
    }
    return { sessionId, skipped: reason };
  }

  async function extractSession(sessionId: string, { force = false }: { force?: boolean } = {}): Promise<ExtractResult> {
    const state = sessionOf(sessionId);
    if (state.running) return { sessionId, skipped: 'busy' };
    if (state.activity < minMessages) return { sessionId, skipped: 'too-few' };
    if (state.buffer.length === 0) {
      // 全是工具调用、没有一句文字：算这一轮已经看过，别每次扫描都重试。
      commit(state, [], state.lastSeen, state.activity);
      return { sessionId, skipped: 'no-text' };
    }
    if (!force && Date.now() - state.lastActivityAt < idleMs) return { sessionId, skipped: 'idle' };
    state.running = true;
    const snapshot = state.buffer.slice();
    const lastId = snapshot.length > 0 ? snapshot[snapshot.length - 1]!.id : null;
    const coveredActivity = state.activity;
    try {
      const transcript = renderTranscript(snapshot);
      if (transcript.trim() === '') {
        commit(state, snapshot, lastId, coveredActivity);
        return { sessionId, skipped: 'empty' };
      }
      const reply = await callModel(buildExtractPrompt(transcript));
      const output = reply.text;
      const finishReason = reply.finish && (reply.finish.reason as FinishReason | undefined);
      // 流以 error / aborted 结束 = 这一轮模型调用失败，不是「对话里没有值得记的」。
      // 失败时必须保留缓冲等下一轮重试，绝不能像正常空答案那样推进水位（否则这段对话永久丢失）。
      if (finishReason && (finishReason.kind === 'error' || finishReason.kind === 'aborted')) {
        logModelReply(reply, sessionId, '自动提取：模型调用失败');
        return retryLater(state, snapshot, lastId, coveredActivity, sessionId, 'model-error', '自动提取：模型流未正常完成');
      }
      if (output.trim() === '') {
        logModelReply(reply, sessionId, '自动提取：模型无输出');
        // 被 max-tokens 截断 = 这一轮根本没得到答案，不是「读完了没有值得记的」：
        // 保留缓冲等下一轮重试，并计入 3 次上限，不推进水位。
        if (finishReason && finishReason.kind === 'max-tokens') {
          return retryLater(state, snapshot, lastId, coveredActivity, sessionId, 'truncated', '自动提取：被 max-tokens 截断');
        }
        commit(state, snapshot, lastId, coveredActivity);
        return { sessionId, skipped: 'no-output' };
      }
      // L4：解析失败/不是合法 JSON 数组 ≠ 模型说「没有值得记的」。必须区分「合法空数组 []」
      // 与「无法解析」：前者正常完成并推进水位；后者保留缓冲重试，到上限才放弃，期间不推进水位。
      const parsed = parseExtractOutputStrict(output);
      if (!parsed.ok) {
        log.warn('自动提取：模型输出无法解析为 JSON 数组', {
          sessionId,
          finish: finishReason ? finishReason.kind : 'stop',
          length: output.length,
        });
        if (finishReason && finishReason.kind === 'max-tokens') {
          return retryLater(state, snapshot, lastId, coveredActivity, sessionId, 'truncated', '自动提取：被 max-tokens 截断');
        }
        return retryLater(state, snapshot, lastId, coveredActivity, sessionId, 'invalid-output', '自动提取：输出不是合法 JSON 数组');
      }
      const raw = parsed.items;
      const filtered = filterCandidates(raw, {
        maxCandidates,
        minSummaryChars: 8,
        maxSummaryChars: 180,
      });
      // M2：读现有库/inbox 失败不能 catch 成 [] 当成「没有已存在记忆」继续写。
      // 那会把同 key 的旧记忆当成新条目重复创建，或与待确认候选重复。失败时保留缓冲、不 commit、不耗上限。
      let index;
      let inbox;
      try {
        [index, inbox] = await Promise.all([readIndex(root), readInbox(root)]);
      }
      catch (error) {
        log.warn('自动提取：读取现有记忆库或 inbox 失败，保留缓冲等待重试', {
          sessionId,
          messages: snapshot.length,
          message: (error as { message?: string } | null)?.message || String(error),
        });
        return { sessionId, error: true, candidates: 0 };
      }
      const pending = inbox.filter(entry => entry.status === 'pending');
      // 去重与写入口径一致：dedupeAgainst 内部按 sanitize 后的最终 key/value 比较；
      // 同 key 不同值会放行给写入路径按最新覆盖（D1），同 key 同值/不同 key 摘要重合才跳过。
      const deduped = dedupeAgainst(dedupeAgainst(filtered, index), pending);
      const at = clock();
      const runId = autoExtractRunId(at, sessionId);
      let written = 0;
      let saved = 0;
      let skipped = 0;
      let writeFailed = false;
      for (const candidate of deduped) {
        if (autoConfirm && typeof saveCandidate === 'function') {
          try {
            const outcome = await saveCandidate(
              toRememberCandidate(candidate) as unknown as ExtractCandidateInput,
              { sessionId, at, runId },
            ) as { kind?: string; id?: string | null } | null | undefined;
            if (outcome && (outcome.kind === 'duplicate' || outcome.kind === 'deferred')) {
              skipped += 1;
            }
            else if (outcome && outcome.kind === 'rejected') {
              // 写入侧拒收（如 pending 队列满 pending_full）：这一条没落盘，按本次写入失败处理，
              // 保留整段快照缓冲重试，直到写入侧恢复（期间不消耗模型失败次数上限）。
              skipped += 1;
              writeFailed = true;
              log.warn('自动提取：写入侧拒收候选，保留缓冲等待重试', {
                sessionId,
                topic: candidate.topic,
                kind: outcome.kind,
                id: outcome.id ?? null,
              });
              break;
            }
            else {
              // created / updated（以及未显式返回 kind 的旧替身）：已落盘，计入保存；
              // updated 带真实 id，自动提取不依赖 id 记账，这里只做记录。
              saved += 1;
            }
          }
          catch (error) {
            skipped += 1;
            writeFailed = true;
            log.warn('自动提取写入失败', {
              sessionId,
              topic: candidate.topic,
              message: (error as { message?: string } | null)?.message || String(error),
            });
            // 候选没有落盘：保留整段快照缓冲和 activity，不推进覆盖它的水位，下一轮重试。
            break;
          }
          continue;
        }
        try {
          const normalized = toRememberCandidate(candidate);
          // D4：inbox 走 appendInbox 之前的兜底门控——根目录不满足写入策略时不写、保留缓冲待重试。
          if (assertExtractWritable('inbox.md') === null) {
            skipped += 1;
            writeFailed = true;
            log.warn('自动提取写入失败：根目录策略拒绝写入 inbox，保留缓冲等待重试', {
              sessionId,
              topic: candidate.topic,
            });
            break;
          }
          await appendInbox(root, {
            // 进 inbox 的候选与直写使用同一份 sanitize 口径（替换保留序列，避免坏行卡死后续读取）。
            topic: normalized.key,
            summary: normalized.value,
            tags: normalized.tags,
            confidence: normalized.confidence,
            reason: normalized.reason,
            source: { at, sessionId },
            status: 'pending',
            createdAt: at,
          });
        }
        catch (error) {
          skipped += 1;
          writeFailed = true;
          log.warn('自动提取写入失败', {
            sessionId,
            topic: candidate.topic,
            message: (error as { message?: string } | null)?.message || String(error),
          });
          break;
        }
        written += 1;
      }
      if (written > 0) await pruneInbox(root).catch(() => undefined);
      if (writeFailed) {
        // 存储层故障（锁竞争、配额、inbox 写入失败等）不是模型故障：不消耗重试次数，
        // 也不 commit 清空快照，否则候选会永久丢失。
        log.warn('自动提取写入失败，保留缓冲等待重试', {
          sessionId,
          messages: snapshot.length,
          inbox: written,
          saved,
          skipped,
        });
        return { sessionId, error: true, written, saved, candidates: deduped.length };
      }
      commit(state, snapshot, lastId, coveredActivity);
      log.info('自动提取完成', {
        sessionId,
        messages: snapshot.length,
        raw: raw.length,
        candidates: deduped.length,
        inbox: written,
        saved,
        skipped,
        rejected: raw.length - filtered.length,
      });
      return { sessionId, written, saved, candidates: deduped.length };
    }
    catch (error) {
      state.attempts += 1;
      log.warn('自动提取失败', {
        sessionId,
        attempts: state.attempts,
        message: (error as { message?: string } | null)?.message || String(error),
      });
      if (state.attempts >= MAX_ATTEMPTS) {
        // 同一段对话连续失败 3 次就不再重试，否则每一分钟都会烧一次模型调用。
        log.warn('自动提取已放弃本轮', { sessionId, messages: snapshot.length });
        commit(state, snapshot, lastId, coveredActivity);
        state.attempts = 0;
      }
      return { sessionId, error: true };
    }
    finally {
      state.running = false;
    }
  }

  /** 扫一遍所有会话；force=true 时忽略空闲门槛（面板上的「立即提取」）。 */
  async function flush({ force = false }: { force?: boolean } = {}): Promise<ExtractResult[]> {
    const results: ExtractResult[] = [];
    for (const sessionId of [...sessions.keys()]) {
      results.push(await extractSession(sessionId, { force }));
    }
    return results;
  }

  function start(): void {
    if (disposed || timer !== null) return;
    timer = setInterval(() => {
      if (disposed) return;
      void flush({ force: false });
    }, SWEEP_INTERVAL_MS);
    timer.unref?.();
  }

  function dispose(): void {
    disposed = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    persist();
  }

  function status(): Array<{ sessionId: string; buffered: number; activity: number; watermark: string | null; lastActivityAt: number }> {
    return [...sessions.entries()].map(([sessionId, state]) => ({
      sessionId,
      buffered: state.buffer.length,
      activity: state.activity,
      watermark: state.watermark,
      lastActivityAt: state.lastActivityAt,
    }));
  }

  return { recordBatch, record: (sessionId, message) => recordBatch(sessionId, [message]), extractSession, flush, start, dispose, status };
}
