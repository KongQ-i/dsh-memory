/**
 * 结构化插件运行日志（2.6.0）：`<memory_root>/.runtime/plugin-YYYY-MM-DD.jsonl`。
 *
 * - 只落事件码/计数/id/原因，绝不落正文、完整问题、回答、密钥或绝对路径；
 *   消息与 data 统一脱敏截断，敏感键（value/content/query/...）整键丢弃。
 * - 每日文件、单文件超限轮转、默认保留 14 天；写入失败返回 false，不影响主流程。
 * - `readRuntimeLogs` 供 `memory_logs` 工具：按 level/category 过滤、游标分页、
 *   Token 预算约 800（硬上限 2000），超限时优先保留 error/warn 与最新事件。
 * - `bridgePluginLogger` 把旧 `.debug.log` 日志句柄桥接到结构化日志，保留原日志兼容。
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { countTokens } from '../storage/tokens.ts';
import {
  RUNTIME_LOG_POLICY,
  RuntimeStoreError,
  appendRuntimeRecord,
  readRuntimeRecords,
} from '../storage/runtime-store.ts';
import type { PluginLogger } from '../log.ts';
import {
  clipChars,
  hashSessionId,
  redactText,
  sanitizeLogData,
  sanitizeLogMessage,
} from './privacy.ts';

export const RUNTIME_LOG_LEVELS = Object.freeze(['info', 'warn', 'error'] as const);
export type RuntimeLogLevel = typeof RUNTIME_LOG_LEVELS[number];

export const RUNTIME_LOG_CATEGORIES = Object.freeze([
  'lifecycle', 'config', 'recall', 'embedding', 'tools', 'attribution',
  'archive', 'trash', 'cleanup', 'import', 'system', 'error',
] as const);
export type RuntimeLogCategory = typeof RUNTIME_LOG_CATEGORIES[number];

export const RUNTIME_LOG_DEFAULT_LIMIT = 20;
export const RUNTIME_LOG_MAX_LIMIT = 50;
export const RUNTIME_LOG_DEFAULT_BUDGET = 800;
export const RUNTIME_LOG_MAX_BUDGET = 2000;
export const RUNTIME_LOG_RETENTION_DAYS = 14;

function isLevel(value: unknown): value is RuntimeLogLevel {
  return typeof value === 'string' && (RUNTIME_LOG_LEVELS as readonly string[]).includes(value);
}

function isCategory(value: unknown): value is RuntimeLogCategory {
  return typeof value === 'string' && (RUNTIME_LOG_CATEGORIES as readonly string[]).includes(value);
}

function normalizeIso(value: unknown, fallback: Date): string {
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms))
      return new Date(ms).toISOString();
  }
  return fallback.toISOString();
}

function safeOptionalId(value: unknown, maxChars: number = 120): string | undefined {
  if (typeof value !== 'string' || value.trim() === '')
    return undefined;
  const clipped = redactText(value.trim(), maxChars);
  return clipped === '' ? undefined : clipped;
}

function safeEventCode(value: unknown): string {
  if (typeof value !== 'string')
    return 'event';
  const trimmed = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(trimmed) ? trimmed : 'event';
}

export interface RuntimeLogInput {
  readonly level?: RuntimeLogLevel | string;
  readonly category?: RuntimeLogCategory | string;
  readonly event: string;
  readonly message?: string;
  readonly data?: unknown;
  readonly at?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly callId?: string;
  readonly traceId?: string;
}

/**
 * 写入一条结构化运行日志。永不抛错：入参非法回落安全默认，磁盘失败返回 false。
 */
export async function logRuntimeEvent(root: string, input: RuntimeLogInput): Promise<boolean> {
  try {
    if (typeof root !== 'string' || root.trim() === '' || input === null || typeof input !== 'object')
      return false;
    const now = new Date();
    const level: RuntimeLogLevel = isLevel(input.level) ? input.level : 'info';
    const category: RuntimeLogCategory = isCategory(input.category) ? input.category : 'system';
    const at = normalizeIso(input.at, now);
    const rid = randomBytes(4).toString('hex');
    const record: Record<string, unknown> = {
      v: 1,
      at,
      rid,
      level,
      category,
      event: safeEventCode(input.event),
      message: sanitizeLogMessage(typeof input.message === 'string' ? input.message : '', 300),
    };
    if (input.data !== undefined) {
      const data = sanitizeLogData(input.data);
      if (data !== undefined && data !== null)
        record.data = data;
    }
    if (typeof input.sessionId === 'string' && input.sessionId !== '')
      record.sessionId = hashSessionId(input.sessionId);
    const turnId = safeOptionalId(input.turnId);
    if (turnId !== undefined)
      record.turnId = turnId;
    const callId = safeOptionalId(input.callId);
    if (callId !== undefined)
      record.callId = callId;
    const traceId = safeOptionalId(input.traceId);
    if (traceId !== undefined)
      record.traceId = traceId;
    await appendRuntimeRecord(root, RUNTIME_LOG_POLICY, record, { now: new Date(at) });
    return true;
  }
  catch {
    // 日志永远不能影响主流程。
    return false;
  }
}

export interface RuntimeLogEntry {
  readonly at: string;
  readonly level: RuntimeLogLevel;
  readonly category: RuntimeLogCategory;
  readonly event: string;
  readonly message: string;
  readonly data?: unknown;
  readonly traceId?: string;
  readonly turnId?: string;
  readonly callId?: string;
  readonly sessionId?: string;
}

interface StoredRuntimeEvent {
  readonly rid: string;
  readonly ms: number;
  readonly entry: RuntimeLogEntry;
}

function projectStoredRecord(value: unknown, fallbackRid: string): StoredRuntimeEvent | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return null;
  const record = value as Record<string, unknown>;
  if (typeof record.at !== 'string')
    return null;
  const ms = Date.parse(record.at);
  if (!Number.isFinite(ms))
    return null;
  const level = record.level === 'debug' ? 'info' : record.level;
  if (!isLevel(level) || !isCategory(record.category) || typeof record.event !== 'string' || record.event === '')
    return null;
  const rid = typeof record.rid === 'string' && record.rid !== '' ? record.rid : fallbackRid;
  const entry: Record<string, unknown> = {
    at: new Date(ms).toISOString(),
    level,
    category: record.category,
    event: record.event,
    message: sanitizeLogMessage(typeof record.message === 'string' ? record.message : '', 300),
  };
  if (record.data !== undefined) {
    const data = sanitizeLogData(record.data);
    if (data !== undefined && data !== null)
      entry.data = data;
  }
  for (const field of ['traceId', 'turnId', 'callId', 'sessionId'] as const) {
    const raw = record[field];
    if (typeof raw === 'string' && raw !== '')
      entry[field] = clipChars(redactText(raw, 120), 120);
  }
  return { rid, ms, entry: entry as unknown as RuntimeLogEntry };
}

function decodeCursor(cursor: unknown): { ms: number; rid: string } | null {
  if (cursor === undefined || cursor === null || cursor === '')
    return null;
  if (typeof cursor !== 'string')
    throw new TypeError('cursor 必须是字符串');
  if (!/^[A-Za-z0-9_-]+$/.test(cursor))
    throw new TypeError('cursor 无效');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  }
  catch {
    throw new TypeError('cursor 无效');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new TypeError('cursor 无效');
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1 || typeof record.at !== 'string' || typeof record.id !== 'string' || record.id === '' || record.id.length > 200)
    throw new TypeError('cursor 无效');
  const ms = Date.parse(record.at);
  if (!Number.isFinite(ms))
    throw new TypeError('cursor 无效');
  return { ms, rid: record.id };
}

function encodeCursor(item: StoredRuntimeEvent): string {
  return Buffer.from(JSON.stringify({ v: 1, at: new Date(item.ms).toISOString(), id: item.rid }), 'utf8').toString('base64url');
}

export interface RuntimeLogQuery {
  readonly level?: RuntimeLogLevel | string;
  readonly category?: RuntimeLogCategory | string;
  readonly limit?: number;
  readonly cursor?: string | null;
  readonly budgetTokens?: number;
  readonly now?: Date | string;
}

export interface RuntimeLogsPage {
  readonly entries: readonly RuntimeLogEntry[];
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly truncated: boolean;
  readonly estimatedTokens: number;
}

function normalizeLogLimit(limit: unknown): number {
  if (typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0)
    return Math.min(limit, RUNTIME_LOG_MAX_LIMIT);
  return RUNTIME_LOG_DEFAULT_LIMIT;
}

function normalizeLogBudget(budgetTokens: unknown, limit: number): number {
  if (typeof budgetTokens === 'number' && Number.isSafeInteger(budgetTokens) && budgetTokens > 0)
    return Math.min(RUNTIME_LOG_MAX_BUDGET, Math.max(50, budgetTokens));
  // 默认约 800；显式要求更多条（limit 更大）时按每条约 40 Token 放宽，硬上限 2000。
  return Math.min(RUNTIME_LOG_MAX_BUDGET, Math.max(RUNTIME_LOG_DEFAULT_BUDGET, limit * 40));
}

const EMPTY_PAGE: RuntimeLogsPage = Object.freeze({
  entries: [], hasMore: false, nextCursor: null, truncated: false, estimatedTokens: 0,
});

/**
 * 读取运行日志：最新在前；支持 level/category 过滤、游标分页、Token 预算截断。
 * 预算不足时先保留 error/warn 与最新事件；被丢弃或被压缩即标 truncated。
 */
export async function readRuntimeLogs(root: string, query: RuntimeLogQuery = {}): Promise<RuntimeLogsPage> {
  if (query.level !== undefined && query.level !== null && !isLevel(query.level))
    throw new TypeError('level 必须是 info / warn / error');
  if (query.category !== undefined && query.category !== null && !isCategory(query.category))
    throw new TypeError(`category 必须是以下之一：${RUNTIME_LOG_CATEGORIES.join(', ')}`);
  const limit = normalizeLogLimit(query.limit);
  const budget = normalizeLogBudget(query.budgetTokens, limit);
  const cursor = decodeCursor(query.cursor);
  let loaded;
  try {
    loaded = await readRuntimeRecords(root, RUNTIME_LOG_POLICY);
  }
  catch (error) {
    // 运行日志不可用（含 .runtime 被换成符号链接）时返回空页，绝不跟随链接读根外数据。
    if (error instanceof RuntimeStoreError || error instanceof TypeError)
      return EMPTY_PAGE;
    return EMPTY_PAGE;
  }
  const events: StoredRuntimeEvent[] = [];
  for (const record of loaded.records) {
    const projected = projectStoredRecord(record.value, `${record.file}:${record.line}`);
    if (projected === null)
      continue;
    if (query.level !== undefined && query.level !== null && projected.entry.level !== query.level)
      continue;
    if (query.category !== undefined && query.category !== null && projected.entry.category !== query.category)
      continue;
    if (cursor !== null) {
      // 只取严格旧于游标的事件（按时间倒序 + rid 倒序）。
      if (projected.ms > cursor.ms || (projected.ms === cursor.ms && projected.rid >= cursor.rid))
        continue;
    }
    events.push(projected);
  }
  events.sort((left, right) => {
    if (left.ms !== right.ms)
      return right.ms - left.ms;
    return left.rid < right.rid ? 1 : left.rid > right.rid ? -1 : 0;
  });
  if (events.length === 0)
    return EMPTY_PAGE;

  const priorityOf = (level: RuntimeLogLevel): number => (level === 'error' ? 0 : level === 'warn' ? 1 : 2);
  // 第一页先取最新 limit 条作为候选（游标按时间连续推进，分页不重不漏）；
  // 候选内再按 error/warn/最新排序做 Token 预算取舍。
  const pool = events.slice(0, limit);
  const priorityOrder = [...pool].sort((left, right) => {
    const delta = priorityOf(left.entry.level) - priorityOf(right.entry.level);
    if (delta !== 0)
      return delta;
    if (left.ms !== right.ms)
      return right.ms - left.ms;
    return left.rid < right.rid ? 1 : left.rid > right.rid ? -1 : 0;
  });

  const makeBody = (chosen: readonly StoredRuntimeEvent[]): RuntimeLogsPage => {
    const ordered = [...chosen].sort((left, right) => {
      if (left.ms !== right.ms)
        return right.ms - left.ms;
      return left.rid < right.rid ? 1 : left.rid > right.rid ? -1 : 0;
    });
    const hasMore = events.length > ordered.length;
    const oldest = ordered[ordered.length - 1];
    const nextCursor = hasMore && oldest !== undefined ? encodeCursor(oldest) : null;
    return {
      entries: ordered.map(item => item.entry),
      hasMore,
      nextCursor,
      truncated: false,
      estimatedTokens: 0,
    };
  };
  // 保守探测：estimatedTokens 按 5 位占位估算，保证最终页不超过预算。
  const probe = (page: RuntimeLogsPage): number =>
    countTokens(JSON.stringify({ ...page, estimatedTokens: 99999 }, null, 2));

  let selected: StoredRuntimeEvent[] = [];
  let compacted = false;
  for (const candidate of priorityOrder) {
    if (selected.length >= limit)
      break;
    const trial = [...selected, candidate];
    if (probe(makeBody(trial)) <= budget) {
      selected = trial;
      continue;
    }
    // 单条超预算：逐步压缩消息并丢弃 data，仍保留该条（优先 error/warn/最新）。
    let placed = false;
    for (const maxChars of [140, 80, 40, 24]) {
      const base = candidate.entry;
      const compactEntry: RuntimeLogEntry = {
        at: base.at,
        level: base.level,
        category: base.category,
        event: base.event,
        message: clipChars(base.message, maxChars),
        ...(base.traceId === undefined ? {} : { traceId: base.traceId }),
        ...(base.turnId === undefined ? {} : { turnId: base.turnId }),
        ...(base.callId === undefined ? {} : { callId: base.callId }),
        ...(base.sessionId === undefined ? {} : { sessionId: base.sessionId }),
      };
      const compactCandidate: StoredRuntimeEvent = { ...candidate, entry: compactEntry };
      const compactTrial = [...selected, compactCandidate];
      if (probe(makeBody(compactTrial)) <= budget) {
        selected = compactTrial;
        compacted = true;
        placed = true;
        break;
      }
    }
    if (!placed)
      compacted = true;
    // 不 break：继续尝试后面的短条目（可能装得下）；最终 truncated 会如实标记。
  }
  if (selected.length === 0) {
    // 极端预算兜底：至少返回最高优先级的一条最紧凑线索。
    const first = priorityOrder[0]!;
    const base = first.entry;
    selected = [{
      ...first,
      entry: {
        at: base.at, level: base.level, category: base.category, event: base.event,
        message: clipChars(base.message, 24),
      },
    }];
    compacted = true;
  }
  selected.sort((left, right) => {
    if (left.ms !== right.ms)
      return right.ms - left.ms;
    return left.rid < right.rid ? 1 : left.rid > right.rid ? -1 : 0;
  });
  const hasMore = events.length > selected.length;
  const truncated = hasMore || compacted || selected.length < pool.length;
  const body = makeBody(selected);
  let tokens = countTokens(JSON.stringify({ ...body, estimatedTokens: 0 }, null, 2));
  for (let round = 0; round < 4; round += 1) {
    const next = countTokens(JSON.stringify({ ...body, estimatedTokens: tokens }, null, 2));
    if (next === tokens)
      break;
    tokens = next;
  }
  return { ...body, truncated, estimatedTokens: tokens };
}

/** 最近告警计数（供 `memory_status` 附带线索）：默认近 24 小时 warn/error 条数。 */
export async function countRuntimeLogAlerts(
  root: string,
  options: { readonly now?: Date; readonly windowMs?: number } = {},
): Promise<{ readonly warn: number; readonly error: number }> {
  try {
    const now = options.now instanceof Date && Number.isFinite(options.now.getTime()) ? options.now : new Date();
    const windowMs = typeof options.windowMs === 'number' && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? options.windowMs
      : 24 * 60 * 60 * 1000;
    const loaded = await readRuntimeRecords(root, RUNTIME_LOG_POLICY);
    let warn = 0;
    let error = 0;
    for (const record of loaded.records) {
      const value = record.value as Record<string, unknown>;
      if (typeof value.at !== 'string')
        continue;
      const ms = Date.parse(value.at);
      if (!Number.isFinite(ms) || ms < now.getTime() - windowMs || ms > now.getTime() + 60_000)
        continue;
      if (value.level === 'warn')
        warn += 1;
      else if (value.level === 'error')
        error += 1;
    }
    return { warn, error };
  }
  catch {
    return { warn: 0, error: 0 };
  }
}

// ---------------------------------------------------------------- 旧日志桥接

function inferHostCategory(message: string): RuntimeLogCategory {
  const rules: ReadonlyArray<readonly [RegExp, RuntimeLogCategory]> = [
    [/回收站|trash/i, 'trash'],
    [/回收|清理|reclaim|cleanup/i, 'cleanup'],
    [/自动导入|导入|import/i, 'import'],
    [/归档|整合|archive|consolidate/i, 'archive'],
    [/配置|设置|config/i, 'config'],
    [/自动召回|召回|recall/i, 'recall'],
    [/嵌入|向量|embedding/i, 'embedding'],
    [/提取|extract|inbox|待确认/i, 'tools'],
    [/事务|恢复|启动|关闭|apply|停用|卸载/i, 'lifecycle'],
  ];
  for (const [pattern, category] of rules) {
    if (pattern.test(message))
      return category;
  }
  return 'system';
}

/**
 * 包装现有 `.debug.log` 日志句柄：原样写旧日志（兼容不变），并把 info/warn/error
 * 同步桥接到结构化运行日志。debug 仅保留旧日志，避免每次 GET 配置都刷运行日志。
 */
export function bridgePluginLogger(root: string, inner: PluginLogger): PluginLogger {
  const bridge = (level: RuntimeLogLevel, message: string, data?: unknown): void => {
    const category = inferHostCategory(message);
    void logRuntimeEvent(root, {
      level,
      category,
      event: `${category}.host`,
      message,
      ...(data === undefined ? {} : { data }),
    });
  };
  return {
    path: inner.path,
    debug: (message: string, data?: unknown): void => inner.debug(message, data),
    info: (message: string, data?: unknown): void => {
      inner.info(message, data);
      bridge('info', message, data);
    },
    warn: (message: string, data?: unknown): void => {
      inner.warn(message, data);
      bridge('warn', message, data);
    },
    error: (message: string, data?: unknown): void => {
      inner.error(message, data);
      bridge('error', message, data);
    },
  };
}

/** 读取随包版本号（读不到返回空串，不影响日志）。 */
export function readPluginVersion(): string {
  try {
    const text = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
    const parsed: unknown = JSON.parse(text);
    const version = parsed !== null && typeof parsed === 'object' ? (parsed as { version?: unknown }).version : undefined;
    return typeof version === 'string' ? version : '';
  }
  catch {
    return '';
  }
}
