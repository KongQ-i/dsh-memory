/**
 * 把文件库接到 Harness 召回端口：读 INDEX → 统一排序入口（方案 B）→ 加 clue。
 *
 * 召回本身只读；命中记账由 `createHitRecorder` 在注入确认后写入 hits 分片，
 * 或由已提交会话事件的重放消费者按 receipt 去重写入。
 */
import { resolveConfig, resolvePluginConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import {
  attachAssociativeOutcome, selectAssociativeRecall,
} from '../core/associative.ts';
import type { AssociativeRecallOptions, AssociativeSelection } from '../core/associative.ts';
import { warmupAssociativeSemantic } from '../core/associative-semantic.ts';
import { readUsageReceipts, recordMemoryUse } from '../core/memory-use.ts';
import { recordRecallInjection, updateRecallDecision } from '../core/telemetry.ts';
import { createDecayPolicy } from '../core/decay.ts';
import type { DecayPolicy } from '../core/decay.ts';
import { readIndex } from '../storage/repository.ts';
import { createTokenCodec } from '../storage/tokens.ts';
import { resolveMemoryRoot } from '../plugin/host.ts';
import type { UtcInstant } from '../contracts.ts';
import { acknowledgeAdmittedRecallEvent, createHitRecorder } from './hit-recorder.ts';
import type { HitRecorder } from './hit-recorder.ts';
import { createHarnessRecallPlugin, readAdmittedRecall } from './harness.ts';
import type { HarnessRecallOptions, RecallMatch } from './harness.ts';
import { recordDetectedAnswerUsage } from './usage-feedback.ts';
import type { DetectedUsageInput } from './usage-feedback.ts';

/** 每个进程/记忆根只做一次后台语义预热（不写记忆库，只加载模型并补齐向量缓存）。 */
const WARMED_ROOTS = new Set<string>();

function startSemanticWarmupOnce(root: string): void {
  const key = root.toLowerCase();
  if (WARMED_ROOTS.has(key))
    return;
  WARMED_ROOTS.add(key);
  void (async () => {
    try {
      const entries = await readIndex(root);
      await warmupAssociativeSemantic(entries.map(entry => ({
        id: entry.id, topic: entry.topic, summary: entry.summary, tags: entry.tags,
      })));
    }
    catch {
      // 预热失败不影响确定性召回；下一轮自动降级为确定性路径。
    }
  })();
}

export interface FileRecallOptions {
  readonly root: string;
  readonly config?: MemoryConfig;
  readonly decay?: DecayPolicy;
  readonly now?: () => UtcInstant;
  /** 联想/语义选项；传 false 关闭语义增强（仍保留门控与置信校准）。 */
  readonly associative?: AssociativeRecallOptions | false;
}

export interface FileRecallPluginOptions {
  /** 'admitted' 时不写注入时命中，改由事件重放消费者记账。 */
  readonly hitMode?: 'injected' | 'admitted';
  readonly hitRecorder?: HitRecorder;
  /** 覆盖默认的注入即记钩子；admitted 的契约探测 / 降级由 `apply` 装配。 */
  readonly onInjected?: HarnessRecallOptions['onInjected'];
  /** 2.6.0 有目的联想召回开关；默认 true。false 时回退 2.5 旧适配器路径（保持兼容/对照）。 */
  readonly associative?: boolean;
  /** 是否启用本地保守使用归因落盘（.runtime/usage）；默认 true。 */
  readonly usageFeedback?: boolean;
  /** 传给联想核心的语义选项（测试可注入 fake encoder / 关闭语义）。 */
  readonly associativeOptions?: AssociativeRecallOptions;
  /** 覆盖默认的保守归因输出端口。 */
  readonly onUsage?: HarnessRecallOptions['onUsage'];
  /** 召回遥测端口（供运行日志/调用追踪接线）。 */
  readonly onTelemetry?: HarnessRecallOptions['onTelemetry'];
}

export function createFileRecall(options: FileRecallOptions): HarnessRecallOptions['recall'] {
  const config = resolveConfig(options.config ?? {});
  const decay = options.decay ?? createDecayPolicy(config);
  const clock = options.now ?? (() => new Date().toISOString());
  const associativeOptions: AssociativeRecallOptions = options.associative === false
    ? { semanticEnabled: false }
    : (options.associative ?? {});
  return async (request) => {
    request.signal.throwIfAborted();
    const entries = await readIndex(options.root);
    request.signal.throwIfAborted();
    // 2.6.0 有目的两段式联想第一段：selectAssociativeRecall 内部仍调用统一 `selectRecall`
    // （R1–R9 的资格线/MMR/当前历史分层不动），在其上做置信/衰减/置顶校准、可选本地向量增强、
    // 近重复与新旧冲突处理；返回的数组保持 selectRecall 同序同分同字段（元数据走 WeakMap），
    // 因此手工工具/既有适配器契约不受影响。harness 只看元数据里的高置信候选与档位预算。
    const current = request.current ?? (request.query.trim() === '' ? [] : [request.query]);
    const history = request.history ?? [];
    const selection: AssociativeSelection = await selectAssociativeRecall(
      entries,
      { current, history },
      clock(), decay, config,
      { ...associativeOptions, signal: request.signal },
    );
    const results: RecallMatch[] = [];
    for (const candidate of selection.matches) {
      if (candidate.provenance === 'semantic')
        continue; // 语义独有候选只参与第一段联想卡，不混进确定性候选全集
      results.push({
        id: candidate.id,
        topic: candidate.topic,
        summary: candidate.summary,
        tags: candidate.tags,
        strength: candidate.strength,
        match: candidate.match,
        score: candidate.score,
        clue: 'normal' as const,
      });
    }
    return attachAssociativeOutcome(results, selection);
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
  const associative = options.associative !== false;
  // 默认遥测接线：自动注入写 auto_recall 调用（完整注入块 Token 口径），
  // 0 注入/跳过/错误写轮次判定与 recall.* 运行日志（不含正文/完整问题）。
  // 任何写失败都被 telemetry 自身吞掉，不影响召回与对话。
  const telemetrySink = options.onTelemetry ?? (associative
    ? async (event: Parameters<NonNullable<HarnessRecallOptions['onTelemetry']>>[0]): Promise<void> => {
        try {
          const turnId = event.turnId ?? null;
          const common = {
            root, sessionId: event.sessionId, turnId, at: event.at, trigger: 'auto' as const,
            ...(event.query === undefined ? {} : { query: event.query }),
          };
          if (event.decision === 'injected') {
            const ids = event.injectedIds ?? [];
            const hasMore = (event.overflowCount ?? 0) > 0;
            await recordRecallInjection({
              ...common,
              memoryTokens: event.estimatedTokens ?? 0,
              ids,
              returnedCount: event.entryCount ?? ids.length,
              durationMs: event.durationMs,
              hasMore,
              truncated: hasMore,
              // 模型/缓存尚未预热完成（NOT_READY:*）是启动期正常状态，不算失败降级。
              degraded: event.semantic?.available === false && event.semantic?.attempted === true
                && typeof event.semantic.degraded === 'string' && !event.semantic.degraded.startsWith('NOT_READY'),
            });
            await updateRecallDecision({
              ...common, decision: 'injected', reason: event.reason, ids,
            });
            return;
          }
          await updateRecallDecision({
            ...common,
            decision: event.decision === 'error' ? 'error' : event.decision === 'zero' ? 'zero' : 'skipped',
            reason: event.reason,
            ids: [],
          });
        }
        catch {
          // ignore
        }
      }
    : undefined);
  // 宿主挂载时后台预热本地向量模型并补齐缓存（测试进程不加载真实模型；显式关语义/自定义端口时不预热）。
  if (associative && options.associativeOptions?.semanticEnabled !== false
    && options.associativeOptions?.semantic === undefined
    && process.env.NODE_TEST_CONTEXT === undefined) {
    startSemanticWarmupOnce(root);
  }
  const onUsage = options.onUsage ?? (associative && options.usageFeedback !== false
    ? async (usage: DetectedUsageInput): Promise<void> => {
        // 0) 同一轮已有显式 memory_use 回执（非 local-answer）的 id 不再重复记：显式回执优先。
        let ids: readonly string[] = usage.ids;
        try {
          const since = typeof usage.recallInjectedAt === 'string' ? Date.parse(usage.recallInjectedAt) : NaN;
          if (Number.isFinite(since)) {
            const receipts = await readUsageReceipts(root, { days: 1 });
            const explicit = new Set<string>();
            for (const receipt of receipts) {
              if (receipt.source === 'local-answer')
                continue;
              if (Date.parse(receipt.at) < since)
                continue;
              for (const id of receipt.ids)
                explicit.add(id);
            }
            if (explicit.size > 0)
              ids = ids.filter(id => !explicit.has(id));
          }
        }
        catch {
          // 读回执失败时按本地归因结果照常记录（保守起见不阻断）。
        }
        if (ids.length === 0)
          return;
        const filtered: DetectedUsageInput = { ...usage, ids };
        // 1) 走已有的使用回执通道（core/memory-use.ts）：写 .runtime/used-*.jsonl + confirmed 命中，
        //    让小时归档只对“确认实际使用”的 id 强化（injected 不再自动续命）。
        try {
          await recordMemoryUse({
            root, ids, sessionId: filtered.sessionId, turnId: filtered.turnKey,
            source: 'local-answer', at: new Date().toISOString(),
          });
        }
        catch {
          // 归因写入失败不影响对话；下面仍落一份可审计明细。
        }
        // 2) 同步落本地的脱敏归因明细（.runtime/usage/usage-*.jsonl），供审计/离线评测与
        //    `collectUsedUsage` 聚合；不含正文/回答全文。
        try {
          await recordDetectedAnswerUsage(root, filtered);
        }
        catch {
          // ignore
        }
      }
    : undefined);
  return createHarnessRecallPlugin({
    config,
    tokens: createTokenCodec(),
    recall: createFileRecall({
      root, config,
      ...(options.associativeOptions === undefined ? {} : { associative: options.associativeOptions }),
    }),
    associative,
    ...(fallback === undefined ? {} : { onInjected: fallback }),
    ...(onUsage === undefined ? {} : { onUsage }),
    ...(telemetrySink === undefined ? {} : { onTelemetry: telemetrySink }),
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
