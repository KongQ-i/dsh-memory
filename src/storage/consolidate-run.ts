/**
 * 记忆整合：每天第一次启动时，把相似度高的记忆合并成一条。
 *
 * 走与归档相同的路径：持归档锁 → 读 INDEX/双正文 → 算相似簇 → 一个事务提交
 * （INDEX + 正文 + 报告 + reconcile 留痕 + 回收站）→ 放锁。任何一步失败都不影响插件启动。
 *
 * 设计约束：
 * - **不生成新文本**：合并只做取舍（保留哪条主题/摘要、标签取并集），
 *   确定性核心不能编造内容。
 * - **可追溯**：被合并掉的条目 id 与主题写进 `consolidate.log`，同时先移入回收站
 *   （`trash/trash.json`）并逐条写 `trash-in` 审计；不再直接硬删。
 * - **保护置顶**：置顶条目只会当幸存者，不会被移除。
 * - 每个自然日最多一次，标记文件 `.consolidate.json`，与自动导入同一套 dayKey。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry } from '../contracts.ts';
import { planConsolidation } from '../core/consolidate.ts';
import { createDecayPolicy } from '../core/decay.ts';
import { hashContent } from '../core/journal.ts';
import type { JournalOperation, PreparedTransaction } from '../core/journal.ts';
import { archiveHour } from '../core/time.ts';
import { writeFileAtomic } from './atomic.ts';
import { readBodyState } from './bodies.ts';
import { parseIndexTable, serializeBodyLine, serializeIndexTable } from './format.ts';
import { withArchiveLock } from './lock.ts';
import { assertRootWritable } from './paths.ts';
import { applyTransaction, commitTransaction, prepareTransaction, recoverBeforeWrite } from './transaction.ts';
import {
  TRASH_STORE, appendTrashEntries, ensureTrashDir, makeTrashEntry, readTrashStore,
  serializeTrashStore, trashInAuditLine,
} from './trash.ts';
import type { TrashEntry } from './trash.ts';

/** 标记文件：记录最近一次整合的自然日与统计。 */
export const CONSOLIDATE_MARKER = '.consolidate.json';
/** 去重日志：被合并掉的条目留痕，便于人工复核。 */
export const CONSOLIDATE_LOG = 'consolidate.log';

/** `.consolidate.json` 的内容；缺字段时按空值兜底。 */
interface MarkerState {
  readonly lastRunDay: string;
  readonly attemptedAt: string;
  readonly clusters: number;
  readonly merged: number;
}

export function dayKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

export interface ConsolidateResult {
  readonly ran?: boolean;
  readonly clusters?: number;
  readonly merged?: number;
  /** 本次移入回收站的被合并条目数（与 merged 一致；保留字段便于审计口径）。 */
  readonly trashed?: number;
  readonly skipped?: string;
  readonly reason?: string;
  readonly merges?: readonly {
    readonly survivor: string;
    readonly removed: readonly string[];
    readonly score: number;
  }[];
  readonly problem?: string;
}

export interface ConsolidateOnceOptions {
  readonly config?: Partial<MemoryConfig> | MemoryConfig;
  readonly now?: Date;
  readonly force?: boolean;
  readonly threshold?: number;
  readonly maxMerges?: number;
  /** 宿主卸载时中止等锁。 */
  readonly shouldStop?: () => boolean;
}

export interface ConsolidateLockedOptions {
  readonly config?: Partial<MemoryConfig> | MemoryConfig;
  readonly now?: Date;
  readonly force?: boolean;
  readonly threshold?: number;
  readonly maxMerges?: number;
  /** 持锁复核回调（由调用方锁流程传入；独立调用可省略）。 */
  readonly assertHeld?: () => Promise<void>;
}

async function readText(root: string, relative: string): Promise<string | null> {
  try {
    return await readFile(join(root, relative), 'utf8');
  }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readMarker(root: string): Promise<MarkerState | null> {
  try {
    const parsed = JSON.parse(await readFile(join(root, CONSOLIDATE_MARKER), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    if (typeof parsed.lastRunDay !== 'string') return null;
    return {
      lastRunDay: parsed.lastRunDay,
      attemptedAt: typeof parsed.attemptedAt === 'string' ? parsed.attemptedAt : '',
      clusters: typeof parsed.clusters === 'number' ? parsed.clusters : 0,
      merged: typeof parsed.merged === 'number' ? parsed.merged : 0,
    };
  }
  catch {
    return null;
  }
}

async function writeMarker(root: string, payload: MarkerState): Promise<void> {
  try {
    await writeFileAtomic(join(root, CONSOLIDATE_MARKER), `${JSON.stringify(payload, null, 2)}\n`);
  }
  catch {
    // 标记写失败只会导致明天再跑一次，不影响已完成的整合。
  }
}

async function runConsolidation(root: string, input: {
  readonly config: MemoryConfig;
  readonly nowIso: string;
  readonly hour: string;
  readonly threshold: number;
  readonly maxMerges: number | undefined;
  readonly assertHeld: () => Promise<void>;
}): Promise<ConsolidateResult> {
  const { config, nowIso, hour } = input;
  await recoverBeforeWrite(root);
  const indexOld = await readText(root, 'INDEX.md');
  if (indexOld === null) return { clusters: 0, merged: 0, skipped: 'no-index' };
  let entries: readonly IndexEntry[];
  try {
    entries = parseIndexTable(indexOld);
  }
  catch {
    return { clusters: 0, merged: 0, skipped: 'bad-index' };
  }
  if (entries.length < 2) return { clusters: 0, merged: 0, skipped: 'too-few' };
  const { bodyTexts, bodies } = await readBodyState(root);
  const bodyById = new Map(bodies.map(body => [body.id, body] as const));
  // 规划阶段带上真实正文与 reason：合并必须保留真实内容，不能用摘要冒充正文、把 reason 清空。
  const entriesWithBodies = entries.map(entry => {
    const body = bodyById.get(entry.id);
    return body === undefined ? entry : { ...entry, value: body.value, reason: body.reason };
  });
  const plan = planConsolidation({ entries: entriesWithBodies, threshold: input.threshold, maxMerges: input.maxMerges as number });
  if (plan.merges.length === 0) return { clusters: plan.clusters.length, merged: 0, skipped: 'none' };
  // 幸存者按计划改写；被合并的从 INDEX 与正文里删掉，并先移入回收站。
  const survivorById = new Map(plan.merges.map(item => [item.survivor.id, item.merged] as const));
  const removedIds = new Set(plan.merges.flatMap(item => item.removed));
  const nextEntries: IndexEntry[] = [];
  for (const entry of entries) {
    if (removedIds.has(entry.id)) continue;
    const merged = survivorById.get(entry.id);
    nextEntries.push(merged === undefined ? entry : {
      ...entry,
      topic: merged.topic,
      summary: merged.summary,
      tags: merged.tags,
    });
  }
  const indexAfter = nextEntries.length === 0 ? '' : serializeIndexTable(nextEntries);
  // 正文：幸存者的行按合并结果重写；被合并的行删除。
  const bodyAfter = { ...bodyTexts };
  for (const file of ['facts.md', 'faded.md']) {
    const text = bodyTexts[file];
    if (text === null || text === undefined) continue;
    const lines = text.split('\n');
    const out: string[] = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith('- [')) {
        if (line !== '') out.push(raw);
        continue;
      }
      const id = line.slice(3, line.indexOf(']', 3));
      if (removedIds.has(id)) continue;
      const merged = survivorById.get(id);
      const body = bodyById.get(id);
      if (merged === undefined || body === undefined) {
        out.push(raw);
        continue;
      }
      out.push(serializeBodyLine({
        ...body,
        key: merged.topic,
        value: merged.value,
        reason: merged.reason,
        tags: merged.tags,
        updatedAt: nowIso,
      }));
    }
    const joined = out.map(item => item.trimEnd()).filter(item => item !== '').join('\n');
    bodyAfter[file] = joined === '' ? '' : `${joined}\n`;
  }
  const reportOld = await readText(root, CONSOLIDATE_LOG);
  const lines = plan.merges.map(item => {
    const gone = item.removed.map(id => {
      const entry = entries.find(candidate => candidate.id === id);
      const body = bodyById.get(id);
      // 留可审计的最小凭据：id、主题、正文+理由的内容哈希（不回显原文）。
      const digest = body === undefined ? '?' : hashContent(`${body.value}\u0000${body.reason}`)!.slice(0, 16);
      const pinned = entry?.pin === true ? ' pin' : '';
      return `${id}(${entry === undefined ? '?' : entry.topic}${pinned} sha=${digest})`;
    }).join(' ');
    return `${nowIso} merge ${item.survivor.id}(${item.survivor.topic}) score=${item.score.toFixed(3)} <- ${gone}\n`;
  }).join('');
  const reportAfter = `${reportOld ?? ''}${lines}`;
  // 回收站：被合并条目的完整 INDEX 元数据 + 正文 + 原强度。
  const decayPolicy = createDecayPolicy(config);
  const trashEntries: TrashEntry[] = [];
  for (const id of plan.merges.flatMap(item => item.removed)) {
    const entry = entries.find(candidate => candidate.id === id);
    if (entry === undefined) continue;
    const { strength } = decayPolicy.evaluate(entry, nowIso);
    if (!Number.isFinite(strength) || strength < 0 || strength > 1)
      throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
    trashEntries.push(makeTrashEntry({
      index: entry,
      body: bodyById.get(id) ?? null,
      trashedAt: nowIso,
      reason: 'consolidated',
      strength,
    }));
  }
  let trashBefore: string | null = null;
  let trashAfter: string | null = null;
  if (trashEntries.length > 0) {
    const current = await readTrashStore(root);
    trashBefore = current.raw;
    trashAfter = serializeTrashStore(appendTrashEntries(current.store, trashEntries));
    await ensureTrashDir(root);
  }
  const reconcileOld = await readText(root, 'reconcile.log');
  const reconcileAfter = `${reconcileOld ?? ''}${trashEntries.map(trashInAuditLine).join('')}`;
  const operations: JournalOperation[] = [];
  const add = (phase: JournalOperation['phase'], target: string, before: string | null, after: string | null): void => {
    if (after === null || after === before) return;
    operations.push({
      sequence: operations.length + 1, phase, target,
      beforeHash: hashContent(before), afterHash: hashContent(after), payload: after,
    });
  };
  add('index', 'INDEX.md', indexOld, indexAfter);
  for (const file of ['facts.md', 'faded.md']) {
    add('body', file, bodyTexts[file] ?? null, bodyAfter[file] ?? null);
  }
  add('report', CONSOLIDATE_LOG, reportOld, reportAfter);
  if (trashAfter !== null)
    add('report', TRASH_STORE, trashBefore, trashAfter);
  add('report', 'reconcile.log', reconcileOld, reconcileAfter);
  const transaction: PreparedTransaction = { runId: `consolidate-${hour}`, hour, archiveVersion: '1', operations };
  if (operations.length === 0) return { clusters: plan.clusters.length, merged: 0, skipped: 'noop' };
  await input.assertHeld();
  await prepareTransaction(root, transaction, { advanceCursor: false });
  const outcome = await applyTransaction(root, transaction, { assertHeld: input.assertHeld });
  if (outcome.status === 'reconcile') {
    throw new Error(`整合转人工：${outcome.reconciled ?? '未知目标'} 已被其他进程修改`);
  }
  // 整合不是归档：不得推进 cursor。
  await commitTransaction(root, transaction, nowIso, { advanceCursor: false, assertHeld: input.assertHeld });
  return {
    clusters: plan.clusters.length,
    merged: plan.merges.reduce((sum, item) => sum + item.removed.length, 0),
    trashed: trashEntries.length,
    merges: plan.merges.map(item => ({
      survivor: item.survivor.id, removed: item.removed, score: item.score,
    })),
  };
}

/**
 * 在**已持有归档锁**的前提下执行一次整合（不再取锁）。
 *
 * 供 `reclaimSpace` 把「强制整合 + 腾空」放进同一持锁流程使用；也可供已有锁的上层调用。
 * 行为与 `consolidateOnce` 相同：同日判重、失败标记、`force` 强制整合、写入 `.consolidate.json`。
 */
export async function consolidateOnceLocked(root: string, options: ConsolidateLockedOptions = {}): Promise<ConsolidateResult> {
  const config = resolveConfig(options.config ?? {});
  const now = options.now ?? new Date();
  const today = dayKey(now, config.display_timezone);
  const nowIso = now.toISOString();
  const hour = archiveHour(nowIso);
  const assertHeld = options.assertHeld ?? (async () => undefined);
  if (options.force !== true) {
    const marker = await readMarker(root);
    if (marker !== null && marker.lastRunDay === today)
      return { ran: false, reason: 'already-ran-today', clusters: 0, merged: 0 };
  }
  const threshold = Number.isFinite(options.threshold) ? options.threshold as number : 0.58;
  const result = await runConsolidation(root, {
    config, nowIso, hour, threshold,
    maxMerges: options.maxMerges as number,
    assertHeld,
  });
  if (result.skipped === 'already-ran-today')
    return { ran: false, reason: 'already-ran-today', clusters: 0, merged: 0 };
  await writeMarker(root, {
    lastRunDay: today,
    attemptedAt: nowIso,
    clusters: result.clusters ?? 0,
    merged: result.merged ?? 0,
  });
  return { ran: true, ...result };
}

/**
 * 执行一次整合。
 *
 * @returns 统计。`ran:false` 表示今天已经跑过。
 */
export async function consolidateOnce(root: string, options: ConsolidateOnceOptions = {}): Promise<ConsolidateResult> {
  const config = resolveConfig(options.config ?? {});
  assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
  const now = options.now ?? new Date();
  const today = dayKey(now, config.display_timezone);
  if (options.force !== true) {
    const marker = await readMarker(root);
    if (marker !== null && marker.lastRunDay === today) {
      return { ran: false, reason: 'already-ran-today', clusters: 0, merged: 0 };
    }
  }
  const nowIso = now.toISOString();
  const hour = archiveHour(nowIso);
  // 锁外先看一眼：库不存在或条目不足两条时直接返回，不去抢归档锁。
  // 启动时整合与自动提取/写入共用同一把锁，空库也去抢会让同时发生的写入
  // 撞上「归档锁被其他进程持有」，把本该写入的记忆变成 skipped。
  const peekText = await readText(root, 'INDEX.md');
  if (peekText === null) {
    return { ran: true, clusters: 0, merged: 0, skipped: 'no-index' };
  }
  let peekEntries: readonly IndexEntry[];
  try {
    peekEntries = parseIndexTable(peekText);
  }
  catch {
    return { ran: true, clusters: 0, merged: 0, skipped: 'bad-index' };
  }
  if (peekEntries.length < 2) {
    return { ran: true, clusters: 0, merged: 0, skipped: 'too-few' };
  }
  const lockDir = join(root, '.lock');
  const result = await withArchiveLock(lockDir, {
    runId: `consolidate-${hour}`, pid: process.pid, acquiredAt: nowIso, heartbeatAt: nowIso,
  }, {
    now: nowIso, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
    waitMs: 5_000, retryMs: 25,
    ...(options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop }),
  }, async (assertHeld) => consolidateOnceLocked(root, {
    config, now,
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.threshold === undefined ? {} : { threshold: options.threshold }),
    ...(options.maxMerges === undefined ? {} : { maxMerges: options.maxMerges }),
    assertHeld,
  }));
  if (result.ran === false)
    return { ran: false, reason: result.reason ?? 'already-ran-today', clusters: 0, merged: 0 };
  return result;
}

/**
 * 启动时调用：只做「今天还没跑过」的整合，失败吞掉。
 *
 * 第三参数兼容两种调用：旧调用传 `Date`（可再在第四参传 threshold）；
 * 新调用可直接传阈值 `number`。阈值最终透传给 `consolidateOnce`。
 */
export async function consolidateOnFirstRun(
  root: string,
  config?: Partial<MemoryConfig> | MemoryConfig,
  nowOrThreshold: Date | number = new Date(),
  threshold?: number,
  gate?: { readonly shouldStop?: () => boolean },
): Promise<ConsolidateResult> {
  try {
    const now = nowOrThreshold instanceof Date ? nowOrThreshold : new Date();
    const effectiveThreshold = nowOrThreshold instanceof Date ? threshold : nowOrThreshold;
    const resolvedThreshold = typeof effectiveThreshold === 'number' && Number.isFinite(effectiveThreshold)
      ? effectiveThreshold
      : undefined;
    return await consolidateOnce(root, {
      ...(config === undefined ? {} : { config }),
      now,
      ...(resolvedThreshold === undefined ? {} : { threshold: resolvedThreshold }),
      ...(gate?.shouldStop === undefined ? {} : { shouldStop: gate.shouldStop }),
    });
  }
  catch (error) {
    const problem = error && typeof error === 'object' && 'message' in error
      ? String(error.message)
      : String(error);
    return { ran: false, reason: 'failed', clusters: 0, merged: 0, problem };
  }
}
