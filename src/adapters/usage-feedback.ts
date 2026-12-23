/**
 * 实际用过才强化 —— 使用回执与本地保守归因（2.6.0）。
 *
 * 约定（与 clearing / archive / tools 解耦）：
 * - 落盘：`<root>/.runtime/usage/usage-YYYY-MM-DD.jsonl`（UTC 日期），只追加 JSON 行；
 *   写入走 `storage/containment.ts` 的 `appendFileWithin`（根目录约束 + 目录逐级校验），
 *   同进程内按 root 串行化「去重检查 + 追加」。不写 INDEX、不写 hits 分片、不改事务日志。
 *   日志不含正文/回答全文，只含记忆 id、来源、时间、脱敏后的短证据词。
 * - 只有**确认使用**才应该强化：`source: 'receipt'`（模型显式 memory_use 回执）、
 *   `'user-confirm'`（用户明确确认）或 `'local-answer'`（本地保守兜底：回答明确复现了
 *   该条独有的实体/关键词，且集合内唯一、无歧义）。仅注入或工具返回不产生使用记录。
 * - 归档侧接线建议（clearing 负责）：`runHourlyArchive` 在消费命中/计算强化时，改为只对
 *   `collectUsedUsage(root, { since, until })` 返回的 id 强化（或至少与命中取交集），不再
 *   默认对每个 injected/confirmed 命中 `rep+1`。按 `at`（使用记录时间）落小时；跨小时的
 *   延时归因可给归档窗口留一个宽限（例如上一小时起始前 10 分钟内的记录）。
 *   返回结构：`ReadonlyMap<id, { id, count, lastUsedAt, sources, sessions }>`。
 * - tools 侧接线建议（observability 负责）：`memory_use` 工具 `execute(args, exec)` 调
 *   `recordUseReceipt(root, { sessionId, turnId, ids })`；返回的 `ids/recorded/duplicate`
 *   可直接作为工具结果。即使工具写失败也不得影响回答。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UtcInstant } from '../contracts.ts';
import { safeSessionId } from '../security/policy.ts';
import { appendFileWithin, resolveWithinRealRoot } from '../storage/containment.ts';

export const USAGE_RELATIVE_DIR = '.runtime/usage';
export const USAGE_RECORD_VERSION = 1;
/** 单次回执最多记录的 id 数。 */
export const MAX_USAGE_IDS = 32;
/** 读取时最多扫描的记录数（防御异常膨胀）。 */
const MAX_SCANNED_RECORDS = 50_000;

export type UsageSource = 'receipt' | 'user-confirm' | 'local-answer';
const USAGE_SOURCES: ReadonlySet<string> = new Set(['receipt', 'user-confirm', 'local-answer']);

export interface UsageRecord {
  readonly v: number;
  readonly session: string;
  readonly at: UtcInstant;
  readonly source: UsageSource;
  readonly ids: readonly string[];
  readonly evidence?: readonly string[];
  readonly turnId?: string;
  readonly dedupeKey?: string;
  readonly recallInjectedAt?: UtcInstant;
}

export interface UsedMemoryAggregate {
  readonly id: string;
  readonly count: number;
  readonly lastUsedAt: UtcInstant;
  readonly sources: readonly UsageSource[];
  readonly sessions: readonly string[];
}

export interface RecordUsageInput {
  readonly root: string;
  readonly sessionId: string;
  readonly ids: readonly string[];
  readonly source: UsageSource;
  readonly turnId?: string;
  readonly evidence?: readonly string[];
  /** 同一逻辑事件的幂等键；相同 source+dedupeKey 已存在则跳过。 */
  readonly dedupeKey?: string;
  readonly recallInjectedAt?: UtcInstant;
  readonly at?: UtcInstant;
  readonly nowMs?: () => number;
}

export interface UsageWriteResult {
  readonly recorded: number;
  readonly ids: readonly string[];
  readonly duplicate: boolean;
  readonly file: string;
  readonly at: string;
}

export interface ReadUsageOptions {
  readonly since?: UtcInstant | number;
  readonly until?: UtcInstant | number;
  readonly ids?: readonly string[];
  /** 只保留最近 N 条（按时间倒序取再正序返回）；省略=全部。 */
  readonly limit?: number;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const USAGE_FILE = /^usage-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const CONTROL = /[\u0000-\u001f\u007f]/g;

const QUEUES = new Map<string, Promise<void>>();

function enqueue<T>(root: string, task: () => Promise<T>): Promise<T> {
  const previous = QUEUES.get(root) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  QUEUES.set(root, tail);
  void tail.finally(() => {
    if (QUEUES.get(root) === tail)
      QUEUES.delete(root);
  });
  return run;
}

function sanitizeShort(value: unknown, maxChars: number): string {
  if (typeof value !== 'string')
    return '';
  return value.replace(CONTROL, ' ').trim().slice(0, maxChars);
}

function sanitizeEvidence(evidence: unknown): string[] {
  if (!Array.isArray(evidence))
    return [];
  const out: string[] = [];
  for (const item of evidence) {
    const cleaned = sanitizeShort(item, 40);
    if (cleaned !== '' && !out.includes(cleaned)) {
      out.push(cleaned);
      if (out.length >= 8)
        break;
    }
  }
  return out;
}

function normaliseIds(ids: unknown): string[] {
  if (!Array.isArray(ids))
    return [];
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string')
      continue;
    const trimmed = id.trim();
    if (!SAFE_ID.test(trimmed) || out.includes(trimmed))
      continue;
    out.push(trimmed);
    if (out.length >= MAX_USAGE_IDS)
      break;
  }
  return out;
}

function parseInstant(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value))
    return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed))
      return parsed;
  }
  return NaN;
}

function isoAt(input: RecordUsageInput, nowMs: () => number): string {
  if (input.at !== undefined) {
    const parsed = Date.parse(input.at);
    if (Number.isFinite(parsed))
      return new Date(parsed).toISOString();
  }
  return new Date(nowMs()).toISOString();
}

function usageRelativePath(atIso: string): string {
  const day = /^\d{4}-\d{2}-\d{2}/.test(atIso) ? atIso.slice(0, 10) : new Date().toISOString().slice(0, 10);
  return `${USAGE_RELATIVE_DIR}/usage-${day}.jsonl`;
}

/** 列出根内 usage 分片文件名（仅受管命名，按日期升序）。 */
async function listUsageFiles(root: string): Promise<{ readonly name: string; readonly day: string }[]> {
  let names: string[];
  try {
    names = await readdir(join(root, '.runtime', 'usage'));
  }
  catch {
    return [];
  }
  const files: { name: string; day: string }[] = [];
  for (const name of names) {
    const match = USAGE_FILE.exec(name);
    if (match !== null)
      files.push({ name, day: match[1] ?? '' });
  }
  return files.sort((left, right) => left.day.localeCompare(right.day));
}

function validateRecord(value: unknown): UsageRecord | null {
  if (typeof value !== 'object' || value === null)
    return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.session !== 'string' || raw.session === '')
    return null;
  if (typeof raw.at !== 'string' || !Number.isFinite(Date.parse(raw.at)))
    return null;
  if (typeof raw.source !== 'string' || !USAGE_SOURCES.has(raw.source))
    return null;
  const ids = normaliseIds(raw.ids);
  if (ids.length === 0)
    return null;
  const record: {
    v: number; session: string; at: string; source: UsageSource; ids: readonly string[];
    evidence?: readonly string[]; turnId?: string; dedupeKey?: string; recallInjectedAt?: string;
  } = {
    v: typeof raw.v === 'number' ? raw.v : USAGE_RECORD_VERSION,
    session: raw.session,
    at: new Date(Date.parse(raw.at)).toISOString(),
    source: raw.source as UsageSource,
    ids,
  };
  const evidence = sanitizeEvidence(raw.evidence);
  if (evidence.length > 0)
    record.evidence = evidence;
  const turnId = sanitizeShort(raw.turnId, 128);
  if (turnId !== '')
    record.turnId = turnId;
  const dedupeKey = sanitizeShort(raw.dedupeKey, 160);
  if (dedupeKey !== '')
    record.dedupeKey = dedupeKey;
  if (typeof raw.recallInjectedAt === 'string' && Number.isFinite(Date.parse(raw.recallInjectedAt)))
    record.recallInjectedAt = new Date(Date.parse(raw.recallInjectedAt)).toISOString();
  return record;
}

/** 读单个分片（坏行跳过、不抛错；只读根内真实路径）。 */
async function readUsageFile(root: string, name: string): Promise<UsageRecord[]> {
  let target: string;
  try {
    target = await resolveWithinRealRoot(root, `${USAGE_RELATIVE_DIR}/${name}`);
  }
  catch {
    return [];
  }
  let text: string;
  try {
    text = await readFile(target, 'utf8');
  }
  catch {
    return [];
  }
  const records: UsageRecord[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '')
      continue;
    try {
      const parsed = validateRecord(JSON.parse(line) as unknown);
      if (parsed !== null)
        records.push(parsed);
    }
    catch {
      // 坏行跳过。
    }
  }
  return records;
}

/** 读取全部/范围内的使用记录（旧→新）。 */
export async function readUsageRecords(root: string, options: ReadUsageOptions = {}): Promise<UsageRecord[]> {
  const sinceMs = options.since === undefined ? -Infinity : parseInstant(options.since);
  const untilMs = options.until === undefined ? Infinity : parseInstant(options.until);
  const limit = typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
    ? Math.floor(options.limit)
    : undefined;
  const files = await listUsageFiles(root);
  const records: UsageRecord[] = [];
  for (const file of files) {
    if (records.length >= MAX_SCANNED_RECORDS)
      break;
    // 按文件名日期粗过滤（记录 at 仍精确判断）。
    if (Number.isFinite(sinceMs) && file.day < new Date(sinceMs).toISOString().slice(0, 10))
      continue;
    if (Number.isFinite(untilMs) && file.day > new Date(untilMs).toISOString().slice(0, 10))
      continue;
    const chunk = await readUsageFile(root, file.name);
    for (const record of chunk) {
      const atMs = Date.parse(record.at);
      if (atMs < sinceMs || atMs > untilMs)
        continue;
      if (options.ids !== undefined && !record.ids.some(id => options.ids!.includes(id)))
        continue;
      records.push(record);
      if (records.length >= MAX_SCANNED_RECORDS)
        break;
    }
  }
  records.sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || left.session.localeCompare(right.session));
  if (limit !== undefined && records.length > limit)
    return records.slice(records.length - limit);
  return records;
}

/**
 * 追加一条使用记录。ids 非法/为空返回 recorded=0；提供 dedupeKey 时先查重（同 source+dedupeKey）。
 * 写失败向上抛出（调用方自行决定是否吞掉；harness 的自动归因路径会吞掉，不影响对话）。
 */
export async function recordMemoryUsage(input: RecordUsageInput): Promise<UsageWriteResult> {
  const ids = normaliseIds(input.ids);
  const source = String(input.source);
  if (!USAGE_SOURCES.has(source))
    throw new TypeError(`未知使用来源: ${source}`);
  const nowMs = input.nowMs ?? Date.now;
  const at = isoAt(input, nowMs);
  const relative = usageRelativePath(at);
  if (ids.length === 0)
    return { recorded: 0, ids: [], duplicate: false, file: relative, at };
  if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '')
    throw new TypeError('sessionId 必须是非空字符串');
  const session = safeSessionId(input.sessionId);
  const dedupeKey = sanitizeShort(input.dedupeKey, 160);
  const record: {
    v: number; session: string; at: string; source: UsageSource; ids: readonly string[];
    dedupeKey?: string; turnId?: string; evidence?: readonly string[]; recallInjectedAt?: string;
  } = {
    v: USAGE_RECORD_VERSION, session, at, source: source as UsageSource, ids,
  };
  if (dedupeKey !== '')
    record.dedupeKey = dedupeKey;
  const turnId = sanitizeShort(input.turnId, 128);
  if (turnId !== '')
    record.turnId = turnId;
  const evidence = sanitizeEvidence(input.evidence);
  if (evidence.length > 0)
    record.evidence = evidence;
  if (typeof input.recallInjectedAt === 'string' && Number.isFinite(Date.parse(input.recallInjectedAt)))
    record.recallInjectedAt = new Date(Date.parse(input.recallInjectedAt)).toISOString();

  return enqueue(input.root, async () => {
    if (dedupeKey !== '') {
      // 查今天与昨天的分片即可（归因最多延后一轮对话）。
      const dayMs = Date.parse(at);
      const yesterday = new Date(dayMs - 86_400_000).toISOString().slice(0, 10);
      const files = (await listUsageFiles(input.root)).filter(file => file.day === yesterday || file.day === at.slice(0, 10));
      for (const file of files) {
        const existing = await readUsageFile(input.root, file.name);
        if (existing.some(item => item.source === source && item.dedupeKey === dedupeKey && item.session === session))
          return { recorded: 0, ids, duplicate: true, file: relative, at };
      }
    }
    await appendFileWithin(input.root, relative, `${JSON.stringify(record)}\n`);
    return { recorded: ids.length, ids, duplicate: false, file: relative, at };
  });
}

/** memory_use 回执便捷入口：同一轮相同 id 集合幂等。 */
export async function recordUseReceipt(
  root: string,
  input: { readonly sessionId: string; readonly ids: readonly string[]; readonly turnId?: string; readonly at?: UtcInstant; readonly nowMs?: () => number },
): Promise<UsageWriteResult> {
  const ids = normaliseIds(input.ids);
  const dedupeKey = `receipt:${sanitizeShort(input.turnId, 128)}:${[...ids].sort().join(',')}`;
  return recordMemoryUsage({
    root,
    sessionId: input.sessionId,
    ids,
    source: 'receipt',
    dedupeKey,
    ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    ...(input.at === undefined ? {} : { at: input.at }),
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
  });
}

/** 用户明确确认某条记忆被采用：也算确认使用。 */
export async function recordUserConfirmedUse(
  root: string,
  input: { readonly sessionId: string; readonly ids: readonly string[]; readonly turnId?: string; readonly at?: UtcInstant; readonly nowMs?: () => number },
): Promise<UsageWriteResult> {
  const ids = normaliseIds(input.ids);
  const dedupeKey = `confirm:${sanitizeShort(input.turnId, 128)}:${[...ids].sort().join(',')}`;
  return recordMemoryUsage({
    root,
    sessionId: input.sessionId,
    ids,
    source: 'user-confirm',
    dedupeKey,
    ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    ...(input.at === undefined ? {} : { at: input.at }),
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
  });
}

/** 按 id 聚合：确认使用次数、最近使用时间、来源、会话（安全短哈希）。 */
export function aggregateUsage(records: readonly UsageRecord[]): ReadonlyMap<string, UsedMemoryAggregate> {
  const groups = new Map<string, { id: string; count: number; lastMs: number; lastUsedAt: string; sources: UsageSource[]; sessions: string[] }>();
  for (const record of records) {
    const atMs = Date.parse(record.at);
    if (!Number.isFinite(atMs))
      continue;
    for (const id of record.ids) {
      const existing = groups.get(id) ?? { id, count: 0, lastMs: -Infinity, lastUsedAt: record.at, sources: [], sessions: [] };
      existing.count += 1;
      if (atMs > existing.lastMs) {
        existing.lastMs = atMs;
        existing.lastUsedAt = record.at;
      }
      if (!existing.sources.includes(record.source))
        existing.sources.push(record.source);
      if (!existing.sessions.includes(record.session))
        existing.sessions.push(record.session);
      groups.set(id, existing);
    }
  }
  const out = new Map<string, UsedMemoryAggregate>();
  for (const [id, value] of groups) {
    out.set(id, { id, count: value.count, lastUsedAt: value.lastUsedAt, sources: [...value.sources], sessions: [...value.sessions] });
  }
  return out;
}

/** 归档/强化接线：取时间窗内确认使用过的 id → 聚合结果。 */
export async function collectUsedUsage(
  root: string,
  range: { readonly since?: UtcInstant | number; readonly until?: UtcInstant | number } = {},
): Promise<ReadonlyMap<string, UsedMemoryAggregate>> {
  const records = await readUsageRecords(root, {
    ...(range.since === undefined ? {} : { since: range.since }),
    ...(range.until === undefined ? {} : { until: range.until }),
  });
  return aggregateUsage(records);
}

// ================================================================ 本地保守归因（回答复现独有实体/关键词）

export interface InjectedMemoryHint {
  readonly id: string;
  readonly topic: string;
  readonly summary: string;
  readonly tags?: readonly string[];
}

export interface AnswerAttribution {
  readonly ids: readonly string[];
  readonly evidence: Readonly<Record<string, readonly string[]>>;
  readonly reason: string;
}

const UNCERTAIN_ANSWER_RE = /(?:不知道|不确定|记不清|记不得|没有找到|没有相关|无法确认|没有记录|找不到|不清楚|未能找到|没有印象|想不起来|不太确定|没有这方面的记忆|无法确定)/u;

const GENERIC_ATTRIBUTION_TOKENS: ReadonlySet<string> = new Set([
  '记忆', '插件', '项目', '问题', '现在', '之前', '上次', '可以', '我们', '你们', '需要', '应该',
  '已经', '还是', '或者', '然后', '因为', '所以', '如果', '但是', '如何', '为什么', '一个', '一种',
  '没有', '不是', '就是', '这样', '那样', '这些', '那些', '以及', '关于', '对于', '这里', '那里',
  '可能', '其实', '比较', '非常', '知道', '觉得', '希望', '相关', '内容', '情况', '时候', '方式',
  '方法', '要求', '处理', '完成', '开始', '出现', '发现', '提供', '支持', '包括', '通过', '根据',
  '按照', '为了', '什么', '怎么', '这个', '那个', '一下', '进行', '使用', 'memory', 'recall',
  'dsh', 'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'you', 'are',
]);

function attributionTokens(hint: InjectedMemoryHint): { readonly strong: string; readonly keys: readonly string[] } {
  const topicCompact = hint.topic.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const strong = topicCompact.length >= 2 && !GENERIC_ATTRIBUTION_TOKENS.has(topicCompact) ? topicCompact : '';
  const keys = new Set<string>();
  const source = [hint.topic, hint.summary, ...(Array.isArray(hint.tags) ? hint.tags : [])].join('\n').toLowerCase();
  // 中文二元组。
  const cjk = source.replace(/[^\u4e00-\u9fff]/g, ' ');
  for (const run of cjk.split(/\s+/u)) {
    const chars = [...run];
    for (let index = 0; index + 1 < chars.length; index += 1) {
      const gram = `${chars[index] as string}${chars[index + 1] as string}`;
      if (!GENERIC_ATTRIBUTION_TOKENS.has(gram))
        keys.add(gram);
    }
  }
  // 英文/数字整词（≥4，排除通用词与纯数字）。
  for (const word of source.replace(/[\u4e00-\u9fff]/g, ' ').split(/[^a-z0-9]+/u)) {
    if (word.length >= 4 && !/^\d+$/.test(word) && !GENERIC_ATTRIBUTION_TOKENS.has(word))
      keys.add(word);
  }
  // 强主题短语本身不是二元组能覆盖的，不放进普通 key，避免和 strong 重复计。
  keys.delete(strong);
  return { strong, keys: [...keys] };
}

function answerContainsKey(answerLower: string, answerCompact: string, answerWords: ReadonlySet<string>, key: string): boolean {
  if (/^[a-z0-9]+$/.test(key))
    return answerWords.has(key) || answerLower.includes(key);
  return answerCompact.includes(key);
}

/**
 * 保守归因：只有回答明确复现了某条注入记忆**独有**（不被其它注入条共享）的实体/关键词
 * 才记为已使用。拿不准不归因：
 * - 回答过短（<12 字符）、含不确定/否认措辞、或整体是反问（含 ?/？）→ 不归因；
 * - 必须命中完整主题短语（强证据）或 ≥2 个互不相同的独有区分词；
 * - 多个注入条目共享的词不算任何一条的独有证据。
 */
export function detectUsedMemoryIds(input: { readonly answer: string; readonly injected: readonly InjectedMemoryHint[] }): AnswerAttribution {
  const answer = typeof input.answer === 'string' ? input.answer : '';
  const hints = Array.isArray(input.injected) ? input.injected : [];
  const none = (reason: string): AnswerAttribution => ({ ids: [], evidence: {}, reason });
  if (hints.length === 0 || answer.trim().length < 12)
    return none('answer-too-short');
  if (UNCERTAIN_ANSWER_RE.test(answer))
    return none('uncertain-answer');
  if (/[?？]/.test(answer))
    return none('answer-is-question');

  const answerLower = answer.toLowerCase();
  const answerCompact = answerLower.replace(/[^\p{L}\p{N}]+/gu, '');
  const answerWords = new Set<string>();
  for (const word of answerLower.replace(/[\u4e00-\u9fff]/g, ' ').split(/[^a-z0-9]+/u)) {
    if (word !== '')
      answerWords.add(word);
  }

  const parsed = hints.map(hint => ({
    id: hint.id,
    ...attributionTokens(hint),
  }));
  // 统计每个 key 出现在多少条注入记忆里：只有出现一次的才算“独有”。
  const frequency = new Map<string, number>();
  for (const item of parsed) {
    for (const key of item.keys)
      frequency.set(key, (frequency.get(key) ?? 0) + 1);
    if (item.strong !== '')
      frequency.set(`s:${item.strong}`, (frequency.get(`s:${item.strong}`) ?? 0) + 1);
  }
  // 主题短语的独有性更严：一条记忆的主题是另一条的 substring（如“发布流程” vs
  // “发布流程回滚”）时，两者共享该短语，谁都不能拿它当独有强证据。
  const strongExclusive = (strong: string): boolean => {
    if (strong === '')
      return false;
    let owners = 0;
    for (const other of parsed) {
      if (other.strong !== '' && (other.strong.includes(strong) || strong.includes(other.strong)))
        owners += 1;
    }
    return owners === 1;
  };

  const ids: string[] = [];
  const evidence: Record<string, readonly string[]> = {};
  for (const item of parsed) {
    const matched: string[] = [];
    if (item.strong !== '' && strongExclusive(item.strong)
      && answerContainsKey(answerLower, answerCompact, answerWords, item.strong)) {
      matched.push(item.strong);
    }
    let normalMatches = 0;
    for (const key of item.keys) {
      if ((frequency.get(key) ?? 0) !== 1)
        continue;
      if (!answerContainsKey(answerLower, answerCompact, answerWords, key))
        continue;
      normalMatches += 1;
      if (matched.length < 6)
        matched.push(key);
    }
    if (matched.length > 0 && (matched[0] === item.strong || normalMatches >= 2)) {
      ids.push(item.id);
      evidence[item.id] = matched.slice(0, 6);
    }
  }
  if (ids.length === 0)
    return none('no-unique-evidence');
  return { ids, evidence, reason: 'unique-evidence-reproduced' };
}

interface RawMessageLike {
  readonly id?: unknown;
  readonly role?: unknown;
  readonly source?: { readonly kind?: unknown } | null;
  readonly content?: unknown;
}

function rawMessageOf(value: unknown): RawMessageLike | null {
  return typeof value === 'object' && value !== null ? value as RawMessageLike : null;
}

function textOfRawMessage(message: RawMessageLike): string {
  const blocks: readonly unknown[] = Array.isArray(message.content) ? message.content : [];
  return blocks
    .filter((block): block is { type: 'text'; text: string } => {
      if (typeof block !== 'object' || block === null)
        return false;
      const candidate = block as { type?: unknown; text?: unknown };
      return candidate.type === 'text' && typeof candidate.text === 'string';
    })
    .map(block => block.text)
    .join('\n')
    .trim();
}

export interface PreviousRecallExchange {
  readonly hints: readonly InjectedMemoryHint[];
  readonly answer: string;
  readonly injectedAt: string | null;
  readonly turnKey: string;
}

/** 解析注入的回忆文本（兼容 2.5 旧格式 summary 与 2.6 紧凑卡 gist/deepRead）。 */
export function parseInjectedMemoryHints(text: string): InjectedMemoryHint[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  }
  catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null)
    return [];
  const raw = parsed as { kind?: unknown; memories?: unknown };
  if (raw.kind !== 'memory-context' || !Array.isArray(raw.memories))
    return [];
  const hints: InjectedMemoryHint[] = [];
  for (const item of raw.memories) {
    if (typeof item !== 'object' || item === null)
      continue;
    const memory = item as { id?: unknown; topic?: unknown; summary?: unknown; gist?: unknown; tags?: unknown };
    if (typeof memory.id !== 'string' || memory.id === '')
      continue;
    const summary = typeof memory.gist === 'string' ? memory.gist
      : typeof memory.summary === 'string' ? memory.summary : '';
    hints.push({
      id: memory.id,
      topic: typeof memory.topic === 'string' ? memory.topic : '',
      summary,
      tags: Array.isArray(memory.tags) ? memory.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    });
  }
  return hints;
}

/**
 * 从真实会话消息（deriveMessages 原始列表）中找上一轮「记忆注入 → 助手真实回答」：
 * - 取最后一条 `role=user, source.kind='dsh-memory-recall'`；
 * - 它的回答 = 其后直到下一条真实用户消息/下一次注入前的所有 assistant(model) 纯文本；
 * - 还没回答（空回答）返回 null。
 */
export function extractPreviousRecallExchange(messages: readonly unknown[]): PreviousRecallExchange | null {
  if (!Array.isArray(messages) || messages.length === 0)
    return null;
  let recallIndex = -1;
  let recallMessage: RawMessageLike | null = null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = rawMessageOf(messages[index]);
    if (message === null)
      continue;
    if (message.role === 'user' && message.source?.kind === 'dsh-memory-recall') {
      recallIndex = index;
      recallMessage = message;
      break;
    }
  }
  if (recallIndex < 0 || recallMessage === null)
    return null;
  const hints = parseInjectedMemoryHints(textOfRawMessage(recallMessage));
  if (hints.length === 0)
    return null;
  const answers: string[] = [];
  for (let index = recallIndex + 1; index < messages.length; index += 1) {
    const message = rawMessageOf(messages[index]);
    if (message === null)
      continue;
    if (message.role === 'user' && (message.source?.kind === 'user' || message.source?.kind === 'dsh-memory-recall'))
      break;
    if (message.role === 'assistant' && message.source?.kind === 'model') {
      const text = textOfRawMessage(message);
      if (text !== '')
        answers.push(text);
    }
  }
  if (answers.length === 0)
    return null;
  const source = recallMessage.source as { injectedAt?: unknown } | null | undefined;
  const injectedAt = typeof source?.injectedAt === 'string' && Number.isFinite(Date.parse(source.injectedAt))
    ? new Date(Date.parse(source.injectedAt)).toISOString()
    : null;
  const turnKey = typeof recallMessage.id === 'string' && recallMessage.id !== ''
    ? recallMessage.id
    : (injectedAt ?? `index:${recallIndex}`);
  return { hints, answer: answers.join('\n'), injectedAt, turnKey };
}

export interface DetectedUsageInput {
  readonly sessionId: string;
  readonly ids: readonly string[];
  readonly evidence: Readonly<Record<string, readonly string[]>>;
  readonly turnKey: string;
  readonly recallInjectedAt?: string | null;
  readonly at?: UtcInstant;
  readonly nowMs?: () => number;
}

/** 记录本地保守归因结果（source=local-answer；按 turnKey 幂等，重复 pre-step 不重复记）。 */
export async function recordDetectedAnswerUsage(root: string, detected: DetectedUsageInput): Promise<UsageWriteResult> {
  const evidence: string[] = [];
  for (const id of detected.ids) {
    for (const token of detected.evidence[id] ?? []) {
      if (!evidence.includes(token)) {
        evidence.push(token);
        if (evidence.length >= 8)
          break;
      }
    }
    if (evidence.length >= 8)
      break;
  }
  return recordMemoryUsage({
    root,
    sessionId: detected.sessionId,
    ids: detected.ids,
    source: 'local-answer',
    dedupeKey: `answer:${detected.turnKey}`,
    evidence,
    ...(detected.turnKey === '' ? {} : { turnId: detected.turnKey }),
    ...(typeof detected.recallInjectedAt === 'string' ? { recallInjectedAt: detected.recallInjectedAt } : {}),
    ...(detected.at === undefined ? {} : { at: detected.at }),
    ...(detected.nowMs === undefined ? {} : { nowMs: detected.nowMs }),
  });
}
