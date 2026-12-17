/**
 * 命中采集（0.7.2）：把"记忆真的被注入/被提交"这件事落到 `hits/<session>/<hour>.log`。
 *
 * 之前 `readAdmittedRecall` / `createFileRecall` 都只返回候选，没有任何一方写分片，
 * 小时归档永远读不到命中，强化与复活链路整体失效。这里补上两条互斥的入口：
 *
 *   - onInjected：宿主没有会话事件重放时，在召回消息注入的当刻记录（默认）；
 *   - onAdmitted：宿主能重放已提交会话事件时，用 `readAdmittedRecall` 解析事件，
 *     再用 receipt 账本按 `<session>:<seq>` 去重，避免同一事件被重复强化。
 *
 * 两种模式不要同时启用，否则同一条记忆会被计两次命中。
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { safeSessionId } from '../security/policy.ts';
import { appendHitLine } from '../storage/hits.ts';
import { isLockBusyError, withArchiveLock } from '../storage/lock.ts';
import { claimReceipt, releaseReceipt } from '../storage/receipts.ts';
import { assertRootWritable } from '../storage/paths.ts';
import type { Hit, UtcInstant } from '../contracts.ts';
import type { RecallMatch } from './harness.ts';

export interface InjectedRecallInfo {
  readonly sessionId: string;
  readonly injectedAt: UtcInstant;
  readonly entries: readonly RecallMatch[];
}

export interface HitRecorder {
  readonly onInjected: (info: InjectedRecallInfo) => Promise<number>;
  readonly onAdmitted: (sessionId: string, event: unknown) => Promise<number>;
}

const MATCHES: ReadonlySet<string> = new Set(['exact', 'prefix', 'assoc', 'summary']);
const RECEIPT_KEY = /^[A-Za-z0-9._-]{1,64}:\d{1,12}$/;
const RECEIPT_LOCK_TTL_S = 30;
const RECEIPT_LOCK_HEARTBEAT_S = 5;
const RECEIPT_LOCK_WAIT_MS = 5_000;
const RECEIPT_LOCK_RETRY_MS = 25;
/** 注入命中是对话路径上的尽力而为写入：锁忙时有界等待，超时就丢弃并告警，绝不无限阻塞。 */
const HIT_LOCK_WAIT_MS = 2_000;
const HIT_LOCK_RETRY_MS = 25;
const HIT_LOCK_TTL_S = 30;
const HIT_LOCK_HEARTBEAT_S = 5;

/**
 * 同一进程内按归档根目录串联 receipt 操作：锁文件「先到先得」，后到者若直接重试
 * 会在高并发下反复失败；这里先排队，进临界区再拿跨进程归档锁。
 */
const RECEIPT_QUEUES = new Map<string, Promise<void>>();

function enqueueReceipt<T>(root: string, task: () => Promise<T>): Promise<T> {
  const previous = RECEIPT_QUEUES.get(root) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  RECEIPT_QUEUES.set(root, tail);
  void tail.finally(() => {
    if (RECEIPT_QUEUES.get(root) === tail) RECEIPT_QUEUES.delete(root);
  });
  return run;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 在归档锁内执行 receipt 临界区（claim → append → release）。
 * receipts.ts 的账本是读-改-写，跨进程也必须持 `storage/lock.ts` 的归档锁；
 * 归档可能恰好持锁，因此短暂重试而不是立刻失败丢掉这次命中。
 */
async function withReceiptLock<T>(root: string, task: () => Promise<T>): Promise<T> {
  const lockDir = join(root, '.lock');
  const deadline = Date.now() + RECEIPT_LOCK_WAIT_MS;
  for (;;) {
    const now = new Date().toISOString();
    try {
      return await withArchiveLock(lockDir, {
        runId: `receipt-${randomUUID()}`, pid: process.pid, acquiredAt: now, heartbeatAt: now,
      }, {
        now, ttlSeconds: RECEIPT_LOCK_TTL_S, heartbeatSeconds: RECEIPT_LOCK_HEARTBEAT_S,
      }, async () => task());
    }
    catch (error) {
      const busy = error instanceof Error && error.message.includes('归档锁被其他进程持有');
      if (!busy || Date.now() >= deadline) throw error;
      await sleep(RECEIPT_LOCK_RETRY_MS);
    }
  }
}

function toHit(session: string, entry: RecallMatch, injectedAt: UtcInstant, stage: Hit['stage']): Hit {
  const score = typeof entry.score === 'number' && Number.isFinite(entry.score) ? Math.max(0, entry.score) : 0;
  return {
    session,
    id: entry.id,
    injectedAt,
    match: MATCHES.has(entry.match as string) ? entry.match as Hit['match'] : 'summary',
    score,
    clue: entry.clue === 'strong' ? 'strong' : 'normal',
    stage,
  };
}

interface HitWriteResult {
  readonly written: number;
  readonly failed: number;
}

/** 逐条写命中分片（调用方必须已持有归档锁）：单条失败不影响其他条目，但要把失败条数告知调用方。 */
async function writeInjectedHitsUnlocked(
  root: string,
  sessionId: string,
  injectedAt: UtcInstant,
  entries: readonly RecallMatch[],
  stage: Hit['stage'],
): Promise<HitWriteResult> {
  const session = safeSessionId(sessionId);
  let written = 0;
  let failed = 0;
  for (const entry of entries) {
    if (typeof entry?.id !== 'string' || entry.id === '')
      continue;
    try {
      await appendHitLine(root, toHit(session, entry, injectedAt, stage));
      written += 1;
    }
    catch {
      // 尽力而为：分片写失败只影响强化统计，不能拖垮对话。
      failed += 1;
    }
  }
  return { written, failed };
}

/** 返回成功写入的命中条数；单条失败不影响其他条目，也不该让请求失败。 */
export async function recordInjectedHits(
  root: string,
  sessionId: string,
  injectedAt: UtcInstant,
  entries: readonly RecallMatch[],
  stage: 'injected' | 'confirmed' = 'injected',
): Promise<number> {
  if (entries.length === 0)
    return 0;
  assertRootWritable(root);
  // injected 命中同样 append 命中分片，必须与归档消费/重命名分片互斥（H2）。
  // 锁忙时在预算内重试；最终仍写不进时计数丢弃并输出可见告警，不静默消失也不拖垮对话。
  const lockDir = join(root, '.lock');
  const now = new Date().toISOString();
  try {
    return await withArchiveLock(lockDir, {
      runId: `hit-${randomUUID()}`, pid: process.pid, acquiredAt: now, heartbeatAt: now,
    }, {
      now, ttlSeconds: HIT_LOCK_TTL_S, heartbeatSeconds: HIT_LOCK_HEARTBEAT_S,
      waitMs: HIT_LOCK_WAIT_MS, retryMs: HIT_LOCK_RETRY_MS,
    }, async () => (await writeInjectedHitsUnlocked(root, sessionId, injectedAt, entries, stage)).written);
  }
  catch (error) {
    // 只有锁忙/分片写入失败属于「尽力而为命中」可降级范围；其他错误照旧抛出。
    if (isLockBusyError(error) || (error instanceof Error && /归档锁/.test(error.message))) {
      console.warn(`[dsh-memory][hit] 归档锁忙，放弃写入 ${entries.length} 条命中（${sessionId}）`);
      return 0;
    }
    console.warn(`[dsh-memory][hit] 命中写入失败，放弃 ${entries.length} 条（${sessionId}）：${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

/** 重放消费者入口：只认已提交且内容自洽的 user/message 事件。 */
export async function recordAdmittedRecallEvent(root: string, sessionId: string, event: unknown): Promise<number> {
  assertRootWritable(root);
  // harness.js 依赖宿主的 @deepseek-ai/dsh-llm；这里按需加载，
  // 让纯文件库场景（只做注入时采集）不必安装该 peer 也能用命中记录器。
  let readAdmittedRecall: typeof import('./harness.ts').readAdmittedRecall;
  try {
    ({ readAdmittedRecall } = await import('./harness.ts'));
  }
  catch {
    return 0;
  }
  const admitted = readAdmittedRecall!(
    sessionId as Parameters<typeof readAdmittedRecall>[0],
    event as Parameters<typeof readAdmittedRecall>[1],
  );
  if (admitted === null)
    return 0;
  const key = `${safeSessionId(sessionId)}:${admitted.eventSeq}`;
  if (!RECEIPT_KEY.test(key))
    return 0;
  return enqueueReceipt(root, () => withReceiptLock(root, async () => {
    if (!await claimReceipt(root, key, admitted.injectedAt))
      return 0;
    try {
      const result = await writeInjectedHitsUnlocked(root, sessionId, admitted.injectedAt, admitted.entries, 'confirmed');
      if (result.failed > 0) {
        // 有分片没写进去：撤销占位，让同一事件下次重放还能重试，不能永久占着回执。
        await releaseReceipt(root, key).catch(() => false);
      }
      return result.written;
    }
    catch (error) {
      await releaseReceipt(root, key).catch(() => false);
      throw error;
    }
  }));
}

/**
 * 契约切换用（admitted 降级）：确认某个“已提交召回消息”事件确实到达，但这条注入
 * 已经由降级路径按 injected 记过账；这里只占用回执、不再写 confirmed，避免同一条消息
 * 双记。回执占用后，同一事件的后续重放同样会被挡住。
 */
export async function acknowledgeAdmittedRecallEvent(root: string, sessionId: string, event: unknown): Promise<boolean> {
  let readAdmittedRecall: typeof import('./harness.ts').readAdmittedRecall;
  try {
    ({ readAdmittedRecall } = await import('./harness.ts'));
  }
  catch {
    return false;
  }
  const admitted = readAdmittedRecall!(
    sessionId as Parameters<typeof readAdmittedRecall>[0],
    event as Parameters<typeof readAdmittedRecall>[1],
  );
  if (admitted === null)
    return false;
  const key = `${safeSessionId(sessionId)}:${admitted.eventSeq}`;
  if (!RECEIPT_KEY.test(key))
    return false;
  return enqueueReceipt(root, () => withReceiptLock(root, async () => claimReceipt(root, key, admitted.injectedAt)));
}

export function createHitRecorder(root: string): HitRecorder {
  return {
    onInjected: ({ sessionId, injectedAt, entries }) => recordInjectedHits(root, sessionId, injectedAt, entries),
    onAdmitted: (sessionId, event) => recordAdmittedRecallEvent(root, sessionId, event),
  };
}
