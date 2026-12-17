/**
 * 回收空间：用户主动点的一次性修复动作，把库删到「留出 targetFreeRatio 空位」。
 *
 * 与小时归档的容量回收（core/capacity.js）不是同一件事：
 * - `proposeCapacityTrash` / `proposeFadedTrim` 的触发条件是**超过上限**，删到
 *   「正好等于上限」为止；这里要的是**回收到目标空位**（例如删到只剩 90% 容量），
 *   所以「删多少」由目标推算，排序与过滤口径照旧抄它们（先冷区、同区强度升序、
 *   置顶与保护期内不动）。
 * - 归档每小时跑一次、有 cursor 与配额；这里是一次性的，不推进 cursor。
 *
 * 执行顺序（不可调换）：
 *   1. 先整合同类记忆（consolidateOnce 自己取锁；必须在取锁之前完成，不能嵌套持锁）；
 *   2. 锁外先看还超不超，不超就一条不删（用户点错了也别白删）；
 *   3. 进归档锁重读 INDEX → 选候选 → 一个事务提交（INDEX + 双正文）；
 *   4. 事务提交成功后才写 reconcile.log 留痕（留痕失败不影响已完成的删除）。
 *
 * 设计约束：
 * - **保护置顶与保护期**：这两类永不进候选，即使因此删不到目标也不越界。
 * - **有界**：单次最多 maxRemovals 条（默认容量的 5%，至少 20 条），删不到目标就停在
 *   候选用完，不循环重试。
 * - **不生成新文本**：只做删除，未删的行原样保留。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry } from '../contracts.ts';
import { createDecayPolicy } from '../core/decay.ts';
import { hashContent } from '../core/journal.ts';
import type { JournalOperation, PreparedTransaction } from '../core/journal.ts';
import { archiveHour, elapsedHours, epochMillis } from '../core/time.ts';
import { readBodyState } from './bodies.ts';
import { appendFileWithin } from './containment.ts';
import { consolidateOnce } from './consolidate-run.ts';
import { parseIndexTable, serializeIndexTable } from './format.ts';
import { withArchiveLock } from './lock.ts';
import { assertRootWritable } from './paths.ts';
import { applyTransaction, commitTransaction, prepareTransaction, recoverBeforeWrite } from './transaction.ts';

/** 去重/回收/隔离共用的留痕文件。 */
const RECLAIM_LOG = 'reconcile.log';
/** 默认希望回收后留出的空位比例。 */
const DEFAULT_TARGET_FREE_RATIO = 0.1;

export interface ReclaimSpaceResult {
  /** 本次先做的同类整合掉了多少条。 */
  readonly merged: number;
  /** 实际删除的条目数。 */
  readonly removed: number;
  /** 回收后 INDEX 的条数。 */
  readonly rows: number;
  /** config.memory_max_entries。 */
  readonly capacity: number;
  /** 为什么没删：没有 INDEX（undefined）、INDEX 解析失败、或本来就够空。 */
  readonly skipped?: string;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

async function readText(root: string, relative: string): Promise<string | null> {
  try {
    return await readFile(join(root, relative), 'utf8');
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null;
    throw error;
  }
}

/**
 * 单次删除上限：与 core/capacity.js 的 maxTrashPerRound 同口径。
 * 用户把 memory_max_entries 从 1800 改成 100 再点回收时，一次删 1700 条太狠；
 * 分批收敛，用户下次点还能继续。
 */
function maxRemovalsPerRun(capacity: number, options: { readonly maxRemovals?: number }): number {
  if (Number.isSafeInteger(options.maxRemovals) && (options.maxRemovals as number) >= 0)
    return options.maxRemovals as number;
  return Math.max(20, Math.ceil(capacity * 0.05));
}

/**
 * 按正文行去掉指定 id 的条目：只删 `- [<id>] …` 行，其余行原样（含空行以外的字节）保留。
 * 空文件写成空字符串；非空末尾保持一个 `\n`。
 */
function stripBodyLines(text: string | null, removedIds: ReadonlySet<string>): string | null {
  if (text === null)
    return null;
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('- [')) {
      const close = line.indexOf(']', 3);
      const id = close < 0 ? null : line.slice(3, close);
      if (id !== null && removedIds.has(id))
        continue;
      out.push(raw);
      continue;
    }
    // 空行（含文件末尾那个）不进结果，避免留下连续空行。
    if (line !== '')
      out.push(raw);
  }
  return out.length === 0 ? '' : `${out.join('\n')}\n`;
}

/**
 * 回收空间。
 *
 * @param root 记忆库目录。
 * @param options 见 ReclaimSpaceOptions（options.d.ts）。
 * @returns 整合掉多少条、删掉多少条、删后 INDEX 行数、容量；`skipped` 说明为什么没删。
 */
export async function reclaimSpace(root: string, options: {
  readonly config?: Partial<MemoryConfig> | MemoryConfig;
  readonly now?: string;
  readonly targetFreeRatio?: number;
  readonly maxRemovals?: number;
} = {}): Promise<ReclaimSpaceResult> {
  const config = resolveConfig(options.config ?? {});
  assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
  const nowIso = options.now ?? new Date().toISOString();
  // 先校验时间：非法 now 必须在动任何文件之前失败。
  epochMillis(nowIso);
  const capacity = config.memory_max_entries;
  const rawRatio = Number.isFinite(options.targetFreeRatio)
    ? (options.targetFreeRatio as number)
    : DEFAULT_TARGET_FREE_RATIO;
  const targetFreeRatio = Math.min(1, Math.max(0, rawRatio));
  const maxRemovals = maxRemovalsPerRun(capacity, options);
  /** 删到这个行数即达标（capacity * (1 - ratio) 的整数下界）。 */
  const targetRows = Math.max(0, Math.floor(capacity * (1 - targetFreeRatio)));
  // 1. 先整合同类记忆。它自己取归档锁，所以必须在下面取锁之前做完，不能嵌套。
  //    整合失败不能让整件事失败：用户要的是「腾出空间」，同类合并只是顺手做的。
  let merged = 0;
  try {
    const consolidated = await consolidateOnce(root, { config, now: new Date(nowIso), force: true });
    merged = typeof consolidated.merged === 'number' ? consolidated.merged : 0;
  }
  catch (error) {
    merged = 0;
    console.warn('[dsh-memory][reclaim] 整合失败：', error instanceof Error ? error.message : String(error));
  }
  // 2. 再看还超不超。锁外先判一次：不超就一条不删，也省得去抢锁。
  const peekText = await readText(root, 'INDEX.md');
  if (peekText === null)
    return { merged, removed: 0, rows: 0, capacity };
  let peekEntries: readonly IndexEntry[];
  try {
    peekEntries = parseIndexTable(peekText);
  }
  catch {
    return { merged, removed: 0, rows: 0, capacity, skipped: 'bad-index' };
  }
  if (peekEntries.length <= targetRows) {
    return { merged, removed: 0, rows: peekEntries.length, capacity, skipped: 'enough-space' };
  }
  const hour = archiveHour(nowIso);
  const runId = `reclaim-${hour}`;
  const lockDir = join(root, '.lock');
  return withArchiveLock(lockDir, { runId, pid: process.pid, acquiredAt: nowIso, heartbeatAt: nowIso }, {
    now: nowIso, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
  }, async (assertHeld): Promise<ReclaimSpaceResult> => {
    await recoverBeforeWrite(root);
    // 3. 锁内重读：整合与别的进程都可能改过 INDEX，以锁内这份为准。
    const indexOld = await readText(root, 'INDEX.md');
    if (indexOld === null)
      return { merged, removed: 0, rows: 0, capacity };
    let entries: readonly IndexEntry[];
    try {
      entries = parseIndexTable(indexOld);
    }
    catch {
      return { merged, removed: 0, rows: 0, capacity, skipped: 'bad-index' };
    }
    const need = entries.length - targetRows;
    if (need <= 0 || maxRemovals <= 0) {
      return { merged, removed: 0, rows: entries.length, capacity };
    }
    const decay = createDecayPolicy(config);
    // 候选：先冷区后热区，同区按衰减强度升序（最弱先走），再按最后强化时间兜底，
    // 与 core/capacity.js 的 proposeCapacityTrash 完全同序。置顶与保护期内的直接排除。
    const eligible: { entry: IndexEntry; strength: number; zoneRank: number }[] = [];
    for (const entry of entries) {
      if (entry.pin === true)
        continue;
      if (elapsedHours(nowIso, entry.createdAt) < config.protect_hours)
        continue;
      const { strength } = decay.evaluate(entry, nowIso);
      if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
        throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
      }
      eligible.push({ entry, strength, zoneRank: entry.zone === 'faded' ? 0 : 1 });
    }
    eligible.sort((a, b) => a.zoneRank - b.zoneRank
      || a.strength - b.strength
      || epochMillis(a.entry.lastReinforcedAt) - epochMillis(b.entry.lastReinforcedAt));
    // 删到目标为止，且不超过单次上限；候选不够就停在候选用完（不重试、不扩到置顶）。
    const picks = eligible.slice(0, Math.min(need, maxRemovals));
    if (picks.length === 0) {
      return { merged, removed: 0, rows: entries.length, capacity };
    }
    const removedIds = new Set(picks.map(pick => pick.entry.id));
    const { bodyTexts } = await readBodyState(root);
    const bodyAfter: Record<string, string | null> = {};
    for (const file of ['facts.md', 'faded.md']) {
      bodyAfter[file] = stripBodyLines(bodyTexts[file] ?? null, removedIds);
    }
    const nextEntries = entries.filter(entry => !removedIds.has(entry.id));
    // 清空时写「只剩表头」的表而不是空字符串：空文件 parseIndexTable 会判 bad-index，
    // 那会让下一次回收直接罢工（consolidate 写空串的历史包袱不跟它学）。
    const indexAfter = serializeIndexTable(nextEntries);
    const operations: JournalOperation[] = [];
    const add = (phase: JournalOperation['phase'], target: string, before: string | null, after: string | null): void => {
      if (after === null || after === before)
        return;
      operations.push({
        sequence: operations.length + 1, phase, target,
        beforeHash: hashContent(before), afterHash: hashContent(after), payload: after,
      });
    };
    add('index', 'INDEX.md', indexOld, indexAfter);
    for (const file of ['facts.md', 'faded.md']) {
      add('body', file, bodyTexts[file] ?? null, bodyAfter[file] ?? null);
    }
    if (operations.length === 0)
      return { merged, removed: 0, rows: entries.length, capacity };
    const transaction: PreparedTransaction = { runId, hour, archiveVersion: '1', operations };
    // 4. 提交前复核仍持锁：被抢占就中止，绝不和别的进程双写。
    await assertHeld();
    await prepareTransaction(root, transaction);
    const outcome = await applyTransaction(root, transaction, { assertHeld });
    if (outcome.status === 'reconcile') {
      throw new Error(`回收转人工：${outcome.reconciled ?? '未知目标'} 已被其他进程修改`);
    }
    // 回收不是归档：不得推进 cursor。
    await commitTransaction(root, transaction, nowIso, { advanceCursor: false, assertHeld });
    // 5. 留痕放在提交之后：删除已经落盘，日志写不进去只丢可追溯性，不该报失败。
    try {
      await assertHeld();
      await appendFileWithin(root, RECLAIM_LOG, picks
        .map(({ entry, strength }) => `${nowIso} reclaim removed ${entry.id}(${entry.topic}) strength=${strength.toFixed(3)}\n`)
        .join(''));
    }
    catch (error) {
      console.warn('[dsh-memory][reclaim] 留痕失败：', error instanceof Error ? error.message : String(error));
    }
    return { merged, removed: picks.length, rows: nextEntries.length, capacity };
  });
}
