/**
 * 小时归档的一次完整执行（v6 §6.4 的可落地子集）。
 *
 * 取锁 → 读 INDEX/双正文/pending → pending 重放 + 候选准入（分类、配额、回写 pending）
 * → 命中强化与状态计划 → 事务提交（INDEX + 正文 + pending + reconcile + 报告）
 * → 记录配额 → 消费分片 → 放锁。
 *
 * 0.7.2 修复要点：
 *   - hour 统一取整到 UTC 整点，cursor、事务文件名与命中分片键使用同一粒度；
 *   - 正文同时读 facts.md 与 faded.md，冷区条目参与去重/更新；
 *   - pending 队列真正被消费：queued 行按 batch_total 重放，成功的行从队列移除，
 *     超过 pending_stale_days 或已被标记 stale 的行直接丢弃，不再"只进不出"；
 *   - 新条数记入跨调用配额账本。
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { BodyLine, Candidate, Hit, IndexEntry, PendingEntry, UtcInstant } from '../contracts.ts';
import { planHourlyArchive } from '../core/archive.ts';
import type { ArchiveCounts, HourlyArchive } from '../core/archive.ts';
import { createDecayPolicy } from '../core/decay.ts';
import { hashContent } from '../core/journal.ts';
import type { JournalOperation, PreparedTransaction } from '../core/journal.ts';
import { isPendingStale, recoverPending } from '../core/pending.ts';
import { archiveHour } from '../core/time.ts';
import { isCandidateWritable, validatePathSegment } from '../core/validation.ts';
import { planAdmit, applyBodyChanges } from './admit.ts';
import { readBodyState } from './bodies.ts';
import { appendFileWithin, writeFileAtomicWithin } from './containment.ts';
import { parseIndexTable, serializeIndexTable } from './format.ts';
import {
  HIT_DRAINED_LEDGER, consumeHitShard, drainedKey, hitHourKey, listHitShards,
  quarantineHitShard, readDrainedLedger, readHitShard, renderDrainedLedger,
} from './hits.ts';
import { withArchiveLock } from './lock.ts';
import { readPending } from './pending-store.ts';
import { assertRootWritable } from './paths.ts';
import { readQuotaUsage, recordQuotaCreated } from './quota.ts';
import { pruneRetention } from './retention.ts';
import { applyTransaction, commitTransaction, prepareTransaction, recoverBeforeWrite } from './transaction.ts';
import {
  TRASH_STORE, appendTrashEntries, emptyTrashStore, ensureTrashDir, makeTrashEntry,
  readTrashStore, serializeTrashStore, trashInAuditLine,
} from './trash.ts';
import type { TrashEntry, TrashStore } from './trash.ts';

export interface ArchiveRunOptions {
  /** 省略时按 now 归一到 UTC 整点。 */
  readonly hour?: UtcInstant;
  readonly now: UtcInstant;
  /** 省略视为时钟稳定；false 时只写告警报告，不消费命中、不推进 cursor。 */
  readonly clockStable?: boolean;
  readonly runId?: string;
  readonly session?: string;
  readonly candidates?: readonly Candidate[];
  readonly counts?: Partial<ArchiveCounts>;
  readonly config?: MemoryConfig;
  /**
   * true 时本轮只提交归档，不执行保留期清理（补跑中间小时用：避免按墙钟/mtime
   * 提前删掉尚未轮到消费的有效命中分片）。补跑水线追平后的最后一轮省略或传 false。
   */
  readonly deferRetention?: boolean;
}

export interface ArchiveOutcome {
  readonly archive: HourlyArchive;
  readonly consumedSessions: readonly string[];
  readonly written: number;
  readonly skipped: number;
  /** 本轮从 pending 队列成功消费并重放的条数。 */
  readonly consumedPending: number;
  /** 过期/已标记 stale 而被丢弃的队列条数。 */
  readonly droppedStale: number;
  /** 因 max_pending_rows 已满被拒绝入队的新候选条数（旧队列保留；写进 reconcile.log 与返回值）。 */
  readonly rejectedOverflow: number;
  /** 本轮实际消费（移入 consumed）的命中分片键 `${session}/${hour}`，含迟到归并与补搬移。 */
  readonly consumedShards: readonly string[];
  /** 本轮隔离的坏分片键；隔离失败的不在内（它们留在原地等下次重试）。 */
  readonly quarantinedShards: readonly string[];
  /** 本轮按保留期清理掉的历史文件数。时钟告警分支提前返回，不产生该字段。 */
  readonly pruned?: {
    backups: number;
    shards: number;
    journals: number;
    trash: number;
  };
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

/** 命中分片：迟到（key < 当前归档整点）的也归入本轮统一强化，不丢弃。 */
interface CollectedShard {
  readonly session: string;
  readonly hourKey: string;
  readonly drained: boolean;
}

export async function listHitSessions(root: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(join(root, 'hits'), { withFileTypes: true });
    // consumed 是已消费历史，quarantine 是坏分片隔离区，两者都不是待归档会话目录。
    return entries
      .filter(item => item.isDirectory() && item.name !== 'consumed' && item.name !== 'quarantine')
      .map(item => item.name)
      .sort();
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return [];
    throw error;
  }
}

/** 归档后仍在 INDEX 里的条目（trash 的已剔除）。 */
function finalEntriesForHeal(entries: readonly IndexEntry[], _fileOf?: ReadonlyMap<string, string>): readonly IndexEntry[] {
  return entries;
}

export async function runHourlyArchive(root: string, options: ArchiveRunOptions): Promise<ArchiveOutcome> {
  const config = resolveConfig(options.config ?? {});
  assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
  // 统一粒度：不要再直接拿当前时刻当 hour，否则 cursor 与 hits/<hour> 永远对不上。
  const hour = archiveHour(options.hour ?? options.now);
  const runId = options.runId ?? `${hour}#1`;
  const lockDir = join(root, '.lock');
  return withArchiveLock(lockDir, {
    runId, pid: process.pid, acquiredAt: options.now, heartbeatAt: options.now,
  }, {
    now: options.now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
  }, async (assertHeld) => {
    // 本根若遗留未决事务（上次中途失败/崩溃），先恢复再归档，不在半状态上叠加。
    await recoverBeforeWrite(root);
    const indexOld = await readText(root, 'INDEX.md');
    const entries: readonly IndexEntry[] = indexOld === null ? [] : parseIndexTable(indexOld);
    const { bodyTexts, bodies, fileOf } = await readBodyState(root);
    const pendingText = await readText(root, 'pending.md');
    const pendingRows = await readPending(root);
    // 审计/留痕一律「先在锁内补齐并落盘，再基于最新文本规划」：
    // 之前先读旧文本、又在规划前 appendFile 隔离行，导致同轮更新留痕的 beforeHash
    // 基于旧内容，事务应用到 reconcile.log 时必然自冲突转人工（H3）。
    let reconcileText = await readText(root, 'reconcile.log');
    const appendAudit = async (entries: readonly { readonly marker: string; readonly line: string }[]): Promise<void> => {
      const current = reconcileText ?? '';
      // 幂等：中断重试时同一行不重复追加。
      const fresh = entries.filter(entry => !current.includes(entry.marker)).map(entry => entry.line);
      if (fresh.length === 0)
        return;
      reconcileText = `${current}${fresh.join('')}`;
      await writeFileAtomicWithin(root, 'reconcile.log', reconcileText);
    };
    // 崩溃恢复：非本 run 的 processing 行退回 queued，随后按配额重放。
    const active = pendingRows.map(row => recoverPending(row, runId));
    // 历史遗留的坏行（旧版本放进来的、含保留序列的候选）会让 renderPending 抛错，
    // 整轮归档就此卡死。这里把它们隔离并写入 reconcile.log，让队列自愈。
    const writable: PendingEntry[] = [];
    const quarantined: PendingEntry[] = [];
    for (const row of active) {
      if (isCandidateWritable(row.candidate)) writable.push(row);
      else quarantined.push(row);
    }
    if (quarantined.length > 0) {
      await appendAudit(quarantined.map(row => {
        const marker = `pending-quarantine key=${row.candidate.key.slice(0, 40)} runId=${row.runId}`;
        return { marker, line: `${options.now} ${marker}\n` };
      }));
    }
    const replayable = writable.filter(row => (row.status.kind === 'queued' || row.status.kind === 'processing')
      && !isPendingStale(row, options.now, config.pending_stale_days));
    const replay = replayable.slice(0, Math.max(0, config.batch_total));
    const replaySet = new Set(replay.map(row => row.candidate));
    const replayRows = new Set(replay);
    const droppedStale = writable.length - replayable.length + quarantined.length;
    const candidates = [...replay.map(row => row.candidate), ...(options.candidates ?? [])];
    const usage = await readQuotaUsage(root, options.now);
    // 本轮没轮到重放的 queued 行必须原样带回队列（连同原 queuedAt / session / runId）。
    // 之前传空基线，会把这些行连同排队顺序一起静默丢掉。
    // 过期行已被判定丢弃，不能再带回，否则会一直占着 max_pending_rows 的名额。
    const carryOver = replayable
      .filter(row => !replayRows.has(row))
      .map((row): PendingEntry => (row.status.kind === 'processing' ? { ...row, status: { kind: 'queued' } } : row));
    const hourKey = hitHourKey(hour);
    const sessions = options.session === undefined
      ? await listHitSessions(root)
      : [validatePathSegment(options.session)];
    const hits: Hit[] = [];
    const consumedShards: CollectedShard[] = [];
    const quarantinedShards: string[] = [];
    const ledger = await readDrainedLedger(root);
    const nextLedger = new Set(ledger.keys);
    // 时钟不稳定时只写告警报告，不消费也不隔离任何命中分片（保持原保守语义）。
    if (options.clockStable !== false) {
      const alerts: { marker: string; line: string }[] = [];
      for (const session of sessions) {
        const shards = await listHitShards(root, session);
        const existing = new Set(shards);
        // 账本里对应分片已不在盘上（上次已消费成功或已隔离）→ 过期条目清理掉。
        for (const key of [...nextLedger]) {
          const [entrySession, entryHour] = key.split('/');
          if (entrySession === session && entryHour !== undefined && !existing.has(entryHour))
            nextLedger.delete(key);
        }
        // 所有不晚于本次归档整点的未消费分片都纳入本轮：迟到（更早小时）的命中
        // 归入当前可处理时段统一强化，不再永远留在目录里不生效。
        const due = shards.filter(key => key <= hourKey).sort();
        for (const key of due) {
          const relativeKey = drainedKey(session, key);
          if (ledger.keys.has(relativeKey)) {
            // 上次归档已提交记账但分片还没搬走：只补搬移，绝不重复强化。
            consumedShards.push({ session, hourKey: key, drained: true });
            continue;
          }
          let shardHits: readonly Hit[];
          try {
            shardHits = await readHitShard(root, session, key);
          }
          catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            try {
              const moved = await quarantineHitShard(root, session, key, options.now, detail);
              quarantinedShards.push(`${session}/${key}`);
              const marker = `shard-quarantine session=${session} hour=${key} `;
              alerts.push({ marker, line: `${options.now} ${marker}dest=${moved.relative}\n` });
            }
            catch (quarantineError) {
              // 隔离本身失败：分片留在原地，下次归档重试；本轮跳过该分片继续其他会话/小时。
              const qDetail = quarantineError instanceof Error ? quarantineError.message : String(quarantineError);
              const marker = `shard-quarantine-failed session=${session} hour=${key} `;
              alerts.push({ marker, line: `${options.now} ${marker}reason=${qDetail.slice(0, 80)}\n` });
            }
            continue;
          }
          for (const hit of shardHits) {
            // 迟到分片的命中时间属于旧小时：按「归入当前归档时段」重标到本轮整点，
            // 让强化聚合把它算进本轮，且每轮仍受 rep_per_hour_cap 约束。
            hits.push(key === hourKey ? hit : { ...hit, injectedAt: hour });
          }
          nextLedger.add(relativeKey);
          consumedShards.push({ session, hourKey: key, drained: false });
        }
      }
      if (alerts.length > 0)
        await appendAudit(alerts);
    }
    const consumed = [...new Set(consumedShards.map(item => item.session))];
    // 状态流转必须先算出来：移冷要搬正文行、删除要删正文行，
    // 之前只改 INDEX，正文永远留着占 facts_max_lines，报告却写「删除 N」。
    const admitted = planAdmit({
      entries, indexText: indexOld, bodies, bodyTexts, fileOf,
      pending: carryOver, pendingText, reconcileText,
    }, {
      hour, now: options.now, runId,
      candidates,
      usage,
      retryRows: replay,
      paused: entries.filter(entry => entry.zone === 'hot').length > config.index_max_rows,
      ...(options.session === undefined ? {} : { session: validatePathSegment(options.session) }),
      config,
    });
    const rediffered = admitted.deferred.filter(item => replaySet.has(item.candidate)).length;
    const consumedPending = replay.length - rediffered;
    const rejectedOverflow = admitted.rejectedPending.length;
    let counts: ArchiveCounts = {
      created: 0, updated: 0, conflicted: 0,
      pendingRows: admitted.deferred.length + carryOver.length, gapHours: 0,
      ...options.counts,
    };
    counts = { ...counts, ...admitted.counts, pendingRows: admitted.deferred.length + carryOver.length };
    const archive = planHourlyArchive({
      entries: admitted.entries, hits, hour, now: options.now,
      clockStable: options.clockStable !== false, counts, config,
    });
    // 时钟告警：只写报告。不强化、不流转、不消费分片、不推进 cursor，
    // 这样时钟恢复后重跑本小时仍能读到命中；pending 也保持原样等待重放。
    if (options.clockStable === false) {
      await appendFileWithin(root, 'decay-report.md', `${archive.reportLine}\n`);
      return {
        archive, consumedSessions: [], written: 1, skipped: 0,
        consumedPending: 0, droppedStale: 0, rejectedOverflow: 0,
        consumedShards: [], quarantinedShards: [],
      };
    }
    // 把流转落到正文：删除的条目从正文消失，移冷的条目搬到 faded.md，
    // 同时把 INDEX 的「文件」列改成正文实际所在文件。
    const removals = new Set<string>();
    const moves = new Map<string, string>();
    for (const transition of archive.transitions ?? []) {
      if (transition.after === null) {
        removals.add(transition.id);
        continue;
      }
      const before = transition.before;
      const next = transition.after;
      if (next.zone === 'faded' && before.zone === 'hot')
        moves.set(transition.id, 'faded.md');
      else if (next.zone === 'hot' && before.zone === 'faded')
        moves.set(transition.id, 'facts.md');
    }
    // 自愈：历史库里「区」与正文实际所在文件不一致（1.3.6 及更早只改 INDEX 不搬正文，
    // 冷区行全指向不存在的 faded.md）。按区归位，让冷热正文与 INDEX 一致。
    for (const entry of finalEntriesForHeal(archive.entries, fileOf)) {
      if (moves.has(entry.id) || removals.has(entry.id))
        continue;
      // 正文行根本不存在的条目（旧版本遗留、手工删过正文）：不能把 INDEX 的
      // 「文件」列改成另一个同样不存在的文件，那会把悬空指针伪装成合法状态。
      // 留给 reconcile 去暴露，这里不动它。
      if (!fileOf.has(entry.id))
        continue;
      const expected = entry.zone === 'faded' ? 'faded.md' : 'facts.md';
      if ((fileOf.get(entry.id) ?? 'facts.md') !== expected)
        moves.set(entry.id, expected);
    }
    const finalEntries = archive.entries.map(entry => {
      const target = moves.get(entry.id);
      if (target === undefined)
        return entry;
      const current = fileOf.get(entry.id) ?? 'facts.md';
      return current === target ? entry : { ...entry, file: target };
    });
    // 流转后的正文：用 planAdmit 的结果做基底，再套用删除与搬家。
    const bodyOps = admitted.transaction.operations.filter(op => op.phase === 'body');
    const bodyAfter: Record<string, string | null> = {};
    for (const file of ['facts.md', 'faded.md']) {
      const op = bodyOps.find(item => item.target === file);
      bodyAfter[file] = op === undefined ? (bodyTexts[file] ?? null) : op.payload;
    }
    const finalBodies = applyBodyChanges(bodyAfter, fileOf, new Map<string, BodyLine>(), [], removals, moves,
      admitted.bodiesById);
    const indexAfter = finalEntries.length === 0 && indexOld === null
      ? null
      : serializeIndexTable(finalEntries);
    const reportOld = await readText(root, 'decay-report.md');
    const reportAfter = `${reportOld ?? ''}${archive.reportLine}\n`;
    // 所有被移除的条目（自然到期/容量回收/冷区回收）先构造完整回收项；
    // 写入回收站与 INDEX/正文移除在同一个事务里提交（失败回滚、崩溃重放补全）。
    const removedTransitions = (archive.transitions ?? []).filter(transition => transition.after === null);
    const trashEntries: TrashEntry[] = [];
    if (removedTransitions.length > 0) {
      const decayPolicy = createDecayPolicy(config);
      for (const transition of removedTransitions) {
        const before = transition.before;
        const { strength } = decayPolicy.evaluate(before, options.now);
        if (!Number.isFinite(strength) || strength < 0 || strength > 1)
          throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
        const body = admitted.bodiesById.get(transition.id)
          ?? bodies.find(item => item.id === transition.id)
          ?? null;
        const disposition = archive.trashReasons.get(transition.id) ?? { reason: 'natural' as const };
        trashEntries.push(makeTrashEntry({
          index: before,
          body,
          trashedAt: options.now,
          reason: disposition.reason,
          ...(disposition.detail === undefined ? {} : { detail: disposition.detail }),
          strength,
        }));
      }
    }
    let trashBefore: { readonly raw: string | null; readonly store: TrashStore } = {
      raw: null, store: emptyTrashStore(),
    };
    let trashAfter: string | null = null;
    if (trashEntries.length > 0) {
      trashBefore = await readTrashStore(root);
      trashAfter = serializeTrashStore(appendTrashEntries(trashBefore.store, trashEntries));
      await ensureTrashDir(root);
    }
    // 留痕文本：先取 planAdmit 产出的新文本（可能含 update/pending-full），再追加回收站移入审计。
    const admittedReconcile = admitted.transaction.operations.find(operation => operation.target === 'reconcile.log');
    const reconcileBase = admittedReconcile === undefined ? reconcileText : admittedReconcile.payload;
    const trashAudit = trashEntries.map(trashInAuditLine).join('');
    const reconcileAfter = trashAudit === '' ? reconcileBase : `${reconcileBase ?? ''}${trashAudit}`;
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
    for (const file of ['facts.md', 'faded.md'])
      add('body', file, bodyTexts[file] ?? null, finalBodies[file] ?? null);
    // 顺序稳定：INDEX → 双正文 → pending → decay-report → 回收站 → reconcile 留痕 → 命中消费账本（最后）。
    for (const operation of admitted.transaction.operations) {
      if (operation.target !== 'INDEX.md' && operation.phase !== 'body' && operation.target !== 'reconcile.log')
        operations.push({ ...operation, sequence: operations.length + 1 });
    }
    add('report', 'decay-report.md', reportOld, reportAfter);
    if (trashAfter !== null)
      add('report', TRASH_STORE, trashBefore.raw, trashAfter);
    add('report', 'reconcile.log', reconcileText, reconcileAfter);
    // 消费账本随同一事务提交：归档提交与分片搬移之间崩溃时，下一轮据此跳过已计入强化的分片。
    if (consumedShards.length > 0) {
      const ledgerBefore = ledger.raw;
      const ledgerAfter = renderDrainedLedger(nextLedger);
      if (ledgerAfter !== ledgerBefore)
        add('report', HIT_DRAINED_LEDGER, ledgerBefore, ledgerAfter);
    }
    const transaction: PreparedTransaction = { runId, hour, archiveVersion: '1', operations };
    // 提交前复核仍持锁：若已被抢占，立刻中止而不是和别的进程双写。
    await assertHeld();
    await prepareTransaction(root, transaction);
    const outcome = await applyTransaction(root, transaction, { assertHeld });
    if (outcome.status === 'reconcile') {
      throw new Error(`归档转人工：${outcome.reconciled ?? '未知目标'} 已被其他进程修改`);
    }
    await commitTransaction(root, transaction, options.now, { assertHeld });
    await assertHeld();
    await recordQuotaCreated(root, admitted.counts.created, options.now);
    // 事务已提交（cursor 已推进、账本已落盘）：搬移分片失败不影响本轮结果，
    // 残留分片下次会因账本命中而只补搬移、不重复强化。
    for (const shard of consumedShards) {
      try {
        await consumeHitShard(root, shard.session, shard.hourKey);
      }
      catch {
        // 留待下一轮按账本补搬移；不把已提交的归档报成失败。
      }
    }
    // 补跑中间小时不清理保留期：cursor 还落后于水线时，按墙钟/mtime 删未消费分片会
    // 提前删掉尚未轮到消费的有效命中。追平后的最后一轮（或非补跑调用）才执行。
    const pruned = options.deferRetention === true ? undefined : await pruneRetention(root, config, options.now);
    return {
      archive, consumedSessions: consumed, written: outcome.written, skipped: outcome.skipped,
      consumedPending, droppedStale, rejectedOverflow,
      consumedShards: consumedShards.map(item => `${item.session}/${item.hourKey}`),
      quarantinedShards,
      ...(pruned === undefined ? {} : { pruned }),
    };
  });
}
