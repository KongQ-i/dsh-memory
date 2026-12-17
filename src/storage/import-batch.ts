/**
 * 批量准入写入：一次锁、一次事务提交多条候选。
 *
 * 与 `rememberCandidate` 的区别是 candidates 为数组。用户主动导入使用放大后的
 * 配置来绕过频控（quotaBypassed），但去重、分类、双正文、敏感扫描、事务、锁
 * 与容量逻辑完全复用同一套实现。
 *
 * 导入显式声明「绕过配额」：既不消费窗口预算，也不把导入条数记进模型频控账本，
 * 否则一次批量导入会让随后一小时的 memory_remember 全部被拒。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { Candidate, UtcInstant } from '../contracts.ts';
import { archiveHour } from '../core/time.ts';
import { assertCandidateWritable, validatePathSegment } from '../core/validation.ts';
import { planAdmit } from './admit.ts';
import { readBodyState } from './bodies.ts';
import { parseIndexTable } from './format.ts';
import { withArchiveLock } from './lock.ts';
import { readPending } from './pending-store.ts';
import { readQuotaUsage } from './quota.ts';
import { assertRootWritable } from './paths.ts';
import { applyTransaction, commitTransaction, prepareTransaction, recoverBeforeWrite } from './transaction.ts';

export interface ImportBatchOptions {
  readonly now: UtcInstant;
  readonly runId: string;
  readonly session?: string;
  readonly config?: MemoryConfig;
}

export interface ImportBatchOutcome {
  readonly created: number;
  readonly updated: number;
  readonly duplicated: number;
  /** 已进入待重试队列（queued）的条数。 */
  readonly deferred: number;
  /** 待重试队列已满而被拒绝入队（未写入、旧队列保留）的条数。 */
  readonly rejected: number;
  /** 因主题已存在而被跳过、绝不覆盖的条数。 */
  readonly conflicted: number;
  /** 本次新建的条目 id。 */
  readonly ids: readonly string[];
}

/**
 * 外部导入冲突判定用的 key 归一化：统一全/半角（NFKC）、首尾与连续空白、大小写，
 * 避免同一主题因写法变体被当成新 key 再造一条近似重复记忆（L5）。
 * 只用于「是否已存在」比较，不改写实际落盘的 key。
 */
export function normalizeImportKey(key: string): string {
  return key.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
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

export async function importCandidatesBatch(
  root: string,
  candidates: readonly Candidate[],
  options: ImportBatchOptions,
): Promise<ImportBatchOutcome> {
  if (candidates.length === 0) {
    return { created: 0, updated: 0, duplicated: 0, deferred: 0, rejected: 0, conflicted: 0, ids: [] };
  }
  // storage 层不信任调用方：坏候选在取锁之前就拒掉。
  for (const candidate of candidates)
    assertCandidateWritable(candidate);
  const config = resolveConfig(options.config ?? {});
  assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
  const hour = archiveHour(options.now);
  const lockDir = join(root, '.lock');
  return withArchiveLock(lockDir, {
    runId: options.runId, pid: process.pid, acquiredAt: options.now, heartbeatAt: options.now,
  }, {
    now: options.now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
    waitMs: 5_000, retryMs: 25,
  }, async (assertHeld) => {
    await recoverBeforeWrite(root);
    const indexOld = await readText(root, 'INDEX.md');
    const entries = indexOld === null ? [] : parseIndexTable(indexOld);
    const { bodyTexts, bodies, fileOf } = await readBodyState(root);
    const pendingText = await readText(root, 'pending.md');
    const pending = await readPending(root);
    const reconcileText = await readText(root, 'reconcile.log');
    const usage = await readQuotaUsage(root, options.now);
    // 外部导入只新增：同主题已存在时一律跳过，绝不覆盖用户亲手确认过的内容
    // （值、理由、标签、置信度、置顶）。否则别的工具里一份过期 markdown 就能改写本库，
    // 每日自动导入还会每天再改一次。
    const existingKeys = new Set(bodies.map(body => normalizeImportKey(body.key)));
    const fresh: Candidate[] = [];
    let conflicted = 0;
    for (const candidate of candidates) {
      const normalizedKey = normalizeImportKey(candidate.key);
      if (existingKeys.has(normalizedKey)) {
        conflicted += 1;
        continue;
      }
      existingKeys.add(normalizedKey);
      fresh.push(candidate);
    }
    if (fresh.length === 0) {
      return { created: 0, updated: 0, duplicated: 0, deferred: 0, rejected: 0, conflicted, ids: [] };
    }
    const plan = planAdmit({
      entries, indexText: indexOld, bodies, bodyTexts, fileOf,
      pending, pendingText, reconcileText,
    }, {
      hour,
      now: options.now,
      runId: options.runId,
      candidates: fresh,
      usage,
      ...(options.session === undefined ? {} : { session: validatePathSegment(options.session) }),
      config,
    });
    if (plan.transaction.operations.length === 0) {
      return {
        created: 0, updated: 0, duplicated: plan.duplicated,
        deferred: plan.deferred.length, rejected: plan.rejectedPending.length, conflicted, ids: [],
      };
    }
    await assertHeld();
    await prepareTransaction(root, plan.transaction);
    const applied = await applyTransaction(root, plan.transaction, { assertHeld });
    if (applied.status === 'reconcile') {
      throw new Error(`写入转人工：${applied.reconciled ?? '未知目标'} 已被其他进程修改`);
    }
    // 批量导入不是归档：不得推进 cursor，否则会跳过那一小时的归档。
    await commitTransaction(root, plan.transaction, options.now, { advanceCursor: false, assertHeld });
    return {
      created: plan.counts.created,
      updated: plan.counts.updated,
      duplicated: plan.duplicated,
      deferred: plan.deferred.length,
      rejected: plan.rejectedPending.length,
      conflicted,
      ids: [...plan.createdIds],
    };
  });
}
