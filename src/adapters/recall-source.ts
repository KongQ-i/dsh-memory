/**
 * 把文件库接到 Harness 召回端口：读 INDEX → 统一排序入口（方案 B）→ 加 clue。
 *
 * 召回本身只读；命中记账由 `createHitRecorder` 在注入确认后写入 hits 分片，
 * 或由已提交会话事件的重放消费者按 receipt 去重写入。
 */
import { resolveConfig, resolvePluginConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import { createDecayPolicy } from '../core/decay.ts';
import type { DecayPolicy } from '../core/decay.ts';
import { selectRecall } from '../core/ranking.ts';
import { readIndex } from '../storage/repository.ts';
import { createTokenCodec } from '../storage/tokens.ts';
import { resolveMemoryRoot } from '../plugin/host.ts';
import type { UtcInstant } from '../contracts.ts';
import { acknowledgeAdmittedRecallEvent, createHitRecorder } from './hit-recorder.ts';
import type { HitRecorder } from './hit-recorder.ts';
import { createHarnessRecallPlugin, readAdmittedRecall } from './harness.ts';
import type { HarnessRecallOptions } from './harness.ts';

export interface FileRecallOptions {
  readonly root: string;
  readonly config?: MemoryConfig;
  readonly decay?: DecayPolicy;
  readonly now?: () => UtcInstant;
}

export interface FileRecallPluginOptions {
  /** 'admitted' 时不写注入时命中，改由事件重放消费者记账。 */
  readonly hitMode?: 'injected' | 'admitted';
  readonly hitRecorder?: HitRecorder;
  /** 覆盖默认的注入即记钩子；admitted 的契约探测 / 降级由 `apply` 装配。 */
  readonly onInjected?: HarnessRecallOptions['onInjected'];
}

export function createFileRecall(options: FileRecallOptions): HarnessRecallOptions['recall'] {
  const config = resolveConfig(options.config ?? {});
  const decay = options.decay ?? createDecayPolicy(config);
  const clock = options.now ?? (() => new Date().toISOString());
  return async (request) => {
    request.signal.throwIfAborted();
    const entries = await readIndex(options.root);
    request.signal.throwIfAborted();
    // B6：自动与手工共用同一个 `selectRecall`——资格线（时间系数前）与相关性后置
    // 多样性只在入口里判一次；返回的就是最终顺序，调用方不再按乘后 score 二次过滤或重排。
    // 查询按「当前真实用户文本 + 旧→新的真实历史段」传入，由入口做分级加权（方案 B）。
    const results = selectRecall(
      entries,
      { current: request.query, history: request.history ?? [] },
      clock(), decay, config,
    );
    return results.map(result => ({ ...result, clue: 'normal' as const }));
  };
}

/**
 * 文件库 + 默认 token 计数组成的完整召回插件。
 * 默认在注入当刻写 hits 分片；若调用方提供已提交事件重放（hitMode: 'admitted'），
 * 则改由重放消费者写入，避免重复计数。
 */
export function createFileRecallPlugin(
  root: string,
  config: MemoryConfig = resolveConfig(),
  options: FileRecallPluginOptions = {},
) {
  const recorder = options.hitRecorder ?? createHitRecorder(root);
  // `onInjected` 只关心「写没写进去」；类型在选项层收成通知语义，这里做一次桥接。
  const fallback = options.onInjected ?? (options.hitMode === 'admitted'
    ? undefined
    : recorder.onInjected as unknown as NonNullable<HarnessRecallOptions['onInjected']>);
  return createHarnessRecallPlugin({
    config,
    tokens: createTokenCodec(),
    recall: createFileRecall({ root, config }),
    ...(fallback === undefined ? {} : { onInjected: fallback }),
  });
}

export interface RecallPluginConfig {
  readonly memory_root?: string;
  /** 只有宿主确实能重放已提交会话事件时才设为 'admitted'；默认 'injected'。 */
  readonly hit_mode?: 'injected' | 'admitted';
}

export interface RecallPluginContext {
  plugin(plugin: unknown, config?: unknown): unknown;
  on?(name: string, handler: (...args: any[]) => void): unknown;
}

// ---------------------------------------------------------------- B4 admitted 事件桥
//
// DSH 0.3.0-rc.3 的 `session/event` 是提交后 fire-and-forget 事件，回调签名是
// `(session: Session, event: SessionEvent)` 两参（cordis_inspect 实查；rc3-ref 的
// RuntimeContextProjection 也按 `(subject, event)` 监听）。旧实现按单参 `(payload)` 读
// `payload.sessionId`，真实调用里 payload 是 session 对象 → sessionId 恒为空 → 零命中，
// 且 `ctx.on` 不校验事件名、不抛错，于是误判“订阅成功”关掉了 onInjected。
//
// 现在的桥接原则：
//   - 默认（injected）：照旧在 pre-step 注入当刻写 injected 命中。
//   - admitted：始终先装配降级注入。只有当**真实到达的提交事件**里解析出一条合法的
//     `dsh-memory-recall` user/message（readAdmittedRecall 校验原文与 sessionId）时，才认为
//     事件契约成立；此后 pre-step 不再预记，命中只由提交事件写 confirmed（B12 的精确
//     口径：被拒绝/取消的步骤不会多记）。此前已由降级路径写过的注入，其事件到达时只
//     占用回执、不重复写 confirmed（同一条消息永远只记一次）。
//   - 宿主不发事件 / 发来的载荷解不出契约：契约永不成立，降级注入持续生效 → 不会零写入。
//   - 不拿“ctx.on 没抛错”当契约成立的证据；非法事件或非召回消息不触发切换。

/** 历史遗留的候选事件名；当前 DSH 只有 `session/event`，两者都注册时由回执去重。 */
const ADMITTED_EVENT_NAMES: readonly string[] = ['session/event', 'session/committed'];
/** provisional 对账表：最多 1024 条、6 小时后过期（提交事件在注入后毫秒级到达，远小于 TTL）。 */
const PROVISIONAL_TTL_MS = 6 * 60 * 60 * 1000;
const PROVISIONAL_MAX = 1024;

/**
 * 降级路径已按 injected 记账、等待其提交事件来对账的注入表。
 * 纯内存、有界：key = sessionId + injectedAt，不同会话/不同步互不串；
 * 每次写入或对账前先清过期项，再按插入顺序淘汰最旧项，保证不超过 max 条。
 */
export interface ProvisionalInjections {
  readonly entries: Map<string, number>;
  readonly max: number;
  readonly ttlMs: number;
}

export function createProvisionalInjections(max: number = PROVISIONAL_MAX, ttlMs: number = PROVISIONAL_TTL_MS): ProvisionalInjections {
  return {
    entries: new Map(),
    max: Math.max(1, Math.floor(max)),
    ttlMs: Math.max(1, Math.floor(ttlMs)),
  };
}

function provisionalKey(sessionId: string, injectedAt: string): string {
  return `${sessionId}\u0000${injectedAt}`;
}

function pruneProvisional(state: ProvisionalInjections, now: number): void {
  for (const [key, at] of state.entries) {
    if (now - at > state.ttlMs)
      state.entries.delete(key);
  }
}

/** 登记一条已降级记为 injected 的注入；超过上限时从最旧开始淘汰。 */
export function rememberProvisional(state: ProvisionalInjections, sessionId: string, injectedAt: string, now: number = Date.now()): void {
  pruneProvisional(state, now);
  while (state.entries.size >= state.max) {
    const oldest = state.entries.keys().next().value;
    if (oldest === undefined)
      break;
    state.entries.delete(oldest);
  }
  state.entries.set(provisionalKey(sessionId, injectedAt), now);
}

/** 取出（消费）并删除匹配的 provisional 记录；过期项先清掉，返回 false 时调用方走 confirmed 记账。 */
export function takeProvisional(state: ProvisionalInjections, sessionId: string, injectedAt: string, now: number = Date.now()): boolean {
  pruneProvisional(state, now);
  return state.entries.delete(provisionalKey(sessionId, injectedAt));
}

interface AdmittedBridgeState {
  /** 只有见到能通过 readAdmittedRecall 校验的合法提交事件后才置 true。 */
  contractConfirmed: boolean;
  /** 降级路径已按 injected 记账、等待其提交事件来对账的注入。 */
  readonly provisional: ProvisionalInjections;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

interface DecodedSessionEvent {
  readonly sessionId: string;
  readonly event: unknown;
}

/**
 * 解析 session/event 回调实参。权威契约是两参 `(session, event)`；同时容忍旧式单对象
 * `{ sessionId, event }` / `{ session, event }`（旧宿主或测试），但必须同时拿到非空
 * sessionId 与带 string `type` 的 event 才算有效，绝不把任意回调参数当契约成立。
 */
function decodeSessionEventArgs(first: unknown, second: unknown): DecodedSessionEvent | null {
  if (isRecord(second) && typeof second.type === 'string') {
    if (isRecord(first)) {
      const sessionId = typeof first.id === 'string'
        ? first.id
        : (typeof first.sessionId === 'string' ? first.sessionId : '');
      if (sessionId !== '')
        return { sessionId, event: second };
    }
    return null;
  }
  if (second === undefined && isRecord(first)) {
    const event = isRecord(first.event) ? first.event : first;
    if (typeof event.type !== 'string')
      return null;
    const session = isRecord(first.session) ? first.session : null;
    const sessionId = typeof first.sessionId === 'string'
      ? first.sessionId
      : (session !== null && typeof session.id === 'string' ? session.id : '');
    if (sessionId !== '')
      return { sessionId, event };
  }
  return null;
}

/** 召回消息 source.injectedAt（pre-step 生成时写入）；用于与降级记账对账。 */
function sourceInjectedAtOf(event: unknown): string | null {
  if (!isRecord(event) || !isRecord(event.data) || !isRecord(event.data.source))
    return null;
  const injectedAt = event.data.source.injectedAt;
  return typeof injectedAt === 'string' ? injectedAt : null;
}

/**
 * 可选插件行：`dsh-memory/recall`。
 *
 * 召回会往每个请求里注入记忆上下文，属于有行为影响的开关，所以默认不在包里启用，
 * 由用户在 profile patch 中显式加一行。
 */
export function apply(ctx: RecallPluginContext, config: RecallPluginConfig = {}): void {
  const root = resolveMemoryRoot(config.memory_root);
  const resolved = resolvePluginConfig(config);
  const recorder = createHitRecorder(root);

  if (config.hit_mode !== 'admitted' || typeof ctx.on !== 'function') {
    // 默认注入即记；没显式要求 admitted 或宿主没有事件订阅能力时保持原行为。
    ctx.plugin(createFileRecallPlugin(root, resolved, { hitRecorder: recorder }));
    return;
  }

  const state: AdmittedBridgeState = { contractConfirmed: false, provisional: createProvisionalInjections() };

  // 契约证实前的降级注入口：按 injected 记账并登记 provisional；证实后返回空操作，
  // 由已提交事件写 confirmed。写失败只降级统计（recordInjectedHits 已尽力而为）。
  const injectedFallback: NonNullable<HarnessRecallOptions['onInjected']> = async (info): Promise<void> => {
    if (state.contractConfirmed)
      return;
    const written = await recorder.onInjected(info);
    if (typeof written === 'number' && written > 0 && info.entries.length > 0)
      rememberProvisional(state.provisional, info.sessionId, info.injectedAt, Date.now());
  };

  const handleAdmitted = (sessionId: string, event: unknown): void => {
    let admitted: ReturnType<typeof readAdmittedRecall>;
    try {
      admitted = readAdmittedRecall(
        sessionId as Parameters<typeof readAdmittedRecall>[0],
        event as Parameters<typeof readAdmittedRecall>[1],
      );
    }
    catch {
      return; // 畸形事件：不切换契约、不写命中。
    }
    // 只有合法的已提交召回消息才参与契约判定；别的消息/任意事件都不算证据。
    if (admitted === null)
      return;
    const injectedAt = sourceInjectedAtOf(event);
    if (injectedAt !== null && takeProvisional(state.provisional, sessionId, injectedAt, Date.now())) {
      // 这条注入在契约证实前已按 injected 记过账：只占回执、不再写 confirmed。
      state.contractConfirmed = true;
      void acknowledgeAdmittedRecallEvent(root, sessionId, event).catch(() => false);
      return;
    }
    state.contractConfirmed = true;
    // 提交后的精确口径（B12）：事件已提交才写 confirmed；重放按回执去重。
    void recorder.onAdmitted(sessionId, event).catch(() => undefined);
  };

  const listener = (first: unknown, second: unknown): void => {
    const decoded = decodeSessionEventArgs(first, second);
    if (decoded === null)
      return;
    handleAdmitted(decoded.sessionId, decoded.event);
  };

  let subscribed = false;
  for (const name of ADMITTED_EVENT_NAMES) {
    try {
      ctx.on(name, listener);
      subscribed = true;
    }
    catch {
      // 该事件名在当前宿主不可用：继续尝试下一个；都失败则保持默认注入即记。
    }
  }
  if (!subscribed) {
    ctx.plugin(createFileRecallPlugin(root, resolved, { hitRecorder: recorder }));
    return;
  }
  ctx.plugin(createFileRecallPlugin(root, resolved, {
    hitRecorder: recorder,
    hitMode: 'admitted',
    onInjected: injectedFallback,
  }));
}
