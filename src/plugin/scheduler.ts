/**
 * 小时归档的调度与时钟稳定性判定（0.7.2）。
 *
 * 之前 `runHourlyArchive` 只是一个导出函数，运行时没有任何调用方——pending 不会重放、
 * 命中不会强化、cursor 不会推进。这里提供一个与宿主生命周期绑定的调度器：
 *
 *   - 启动时先做崩溃恢复（recoverTransactions），再补跑 cursor 之后的所有整点；
 *   - 之后对齐到 UTC 整点触发，单飞防重入，定时器 unref 不阻塞进程退出；
 *   - 用墙钟 + 单调时钟双采样检测跳变，跳变时只写报告、不消费命中、不推进 cursor。
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { HOUR_MS, archiveHour, epochMillis, hasClockJump } from '../core/time.ts';
import type { ClockSample } from '../core/time.ts';
import { runHourlyArchive } from '../storage/archive-run.ts';
import { appendFileWithin, writeFileAtomicWithin } from '../storage/containment.ts';
import { withArchiveLock } from '../storage/lock.ts';
import { assertRootWritable } from '../storage/paths.ts';
import { readCursorHour, recoverTransactions, resetCursor } from '../storage/transaction.ts';
import { createLogger } from '../log.ts';
import type { MemoryConfig } from '../config.ts';
import type { UtcInstant } from '../contracts.ts';

const CLOCK_SAMPLE = '.clock.json';
const MAX_CATCHUP_HOURS = 48;
/** 同一错误连续出现时，除首次外每这么多次再记一条，避免每次定时器都刷屏。 */
const FAILURE_LOG_EVERY = 10;

export interface DueArchiveResult {
  readonly hour: string;
  readonly written: number;
  readonly consumedPending: number;
  /** 该小时归档返回的告警（如 `fuse-fade 拟21 实20 顺延1`）；无告警时缺省。 */
  readonly warning?: string;
  /** 该小时失败时的可见原因；失败不会中断后续小时的补跑。 */
  readonly error?: string;
}

export async function clockIsStable(root: string, now: UtcInstant): Promise<boolean> {
  const monotonicMs = Number(process.hrtime.bigint() / 1_000_000n);
  let previous: ClockSample | null = null;
  try {
    const data = JSON.parse(await readFile(join(root, CLOCK_SAMPLE), 'utf8')) as
      { pid?: number; wall?: string; monotonicMs?: number } | null;
    // 进程重启后单调时钟基准不同，不能拿旧样本比较。
    if (data?.pid === process.pid && typeof data.wall === 'string'
      && Number.isFinite(data.monotonicMs)) {
      previous = { wall: data.wall, monotonicMs: data.monotonicMs as number };
    }
  }
  catch {
    previous = null;
  }
  const current: ClockSample = { wall: now, monotonicMs };
  let jumped = false;
  try {
    jumped = previous === null ? false : hasClockJump(previous, current);
  }
  catch {
    // 采样本身异常时保守按跳变处理，避免按错误时间做状态流转。
    jumped = true;
  }
  try {
    await mkdir(root, { recursive: true });
    await writeFileAtomicWithin(root, CLOCK_SAMPLE, `${JSON.stringify({ ...current, pid: process.pid })}\n`);
  }
  catch {
    // 采样文件写不了不影响本轮归档。
  }
  return !jumped;
}

/**
 * 补跑 cursor 之后到「上一个已结束整点」之间的所有小时；返回每个小时的执行摘要。
 *
 * 关键：归档的目标是**已经结束**的小时。命中分片按小时键写入（`hits/<session>/<YYYY-MM-DD-HH>.log`），
 * 归档只读自己那个小时的分片。若在 11:00:01 归档 11 点（刚开始），10 点的命中永远读不到，
 * 强化、复活、移冷与分片清理整体失效。
 */
export async function runDueArchives(
  root: string,
  config: MemoryConfig,
  options: { now?: UtcInstant; clockStable?: boolean; log?: PluginLogger } = {},
): Promise<{
  stable: boolean;
  hours: string[];
  results: DueArchiveResult[];
  /** 因 48 小时补跑上限而未执行的小时数。 */
  truncated: number;
  /** 被污染的 cursor（超过最后一个已结束整点）原值；已回退并重跑该小时。 */
  healedCursor: string | null;
}> {
  const now = options.now ?? new Date().toISOString();
  // 根策略落到调度/归档入口：不安全根且未显式放行时，连 .clock.json/告警报告也不写。
  assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
  const stable = options.clockStable ?? await clockIsStable(root, now);
  const log = options.log ?? createLogger(root);
  // 最后一个已结束的整点：当前整点减去一小时。
  const lastCompletedHour = new Date(epochMillis(archiveHour(now)) - HOUR_MS).toISOString();
  let cursor = await readCursorHour(root);
  // 自愈：1.3.6 及更早里 memory_remember 会把 cursor 推到「现在」，
  // 于是调度器从 cursor+1h 起算，永远落在未来，整条归档链路冻结。
  // cursor 超过最后一个已结束整点时视为被污染：回退到「该整点的前一小时」，
  // 这样 start = cursor+1h 正好落在最后一个已结束整点上，把它重跑一遍。
  let healedCursor: string | null = null;
  if (cursor !== null && epochMillis(cursor) > epochMillis(lastCompletedHour)) {
    if (stable === true) {
      healedCursor = cursor;
      // advanceCursor 是单调的，拒绝回退；污染的 cursor 必须显式重置。
      await resetCursor(root, new Date(epochMillis(lastCompletedHour) - HOUR_MS).toISOString());
      cursor = new Date(epochMillis(lastCompletedHour) - HOUR_MS).toISOString();
    }
    else {
      // 时钟不稳定时「未来 cursor」很可能只是墙钟被回拨：不能当成污染自愈回退，
      // 否则时钟恢复后会把已经归档过的小时再重跑一遍。只写告警报告，cursor 原地不动。
      const reportLine = `${now} | clock-warn 时钟不稳定：cursor=${cursor} 位于未来`
        + `（最后已结束整点 ${lastCompletedHour}），跳过归档且不回退、不推进`;
      await appendFileWithin(root, 'decay-report.md', `${reportLine}\n`);
      return { stable, hours: [], results: [], truncated: 0, healedCursor: null };
    }
  }
  const hours: string[] = [];
  if (cursor === null) {
    hours.push(lastCompletedHour);
  }
  else {
    const start = epochMillis(cursor) + HOUR_MS;
    const end = epochMillis(lastCompletedHour);
    for (let at = start; at <= end && hours.length < MAX_CATCHUP_HOURS; at += HOUR_MS) {
      hours.push(new Date(at).toISOString());
    }
  }
  // 补跑被 48 小时上限截断时，剩余缺口必须写进报告，否则用户看不到落后了多少。
  let truncated = 0;
  if (cursor !== null) {
    const totalGap = Math.max(0, Math.floor((epochMillis(lastCompletedHour) - epochMillis(cursor)) / HOUR_MS));
    truncated = Math.max(0, totalGap - hours.length);
  }
  const results: DueArchiveResult[] = [];
  for (let index = 0; index < hours.length; index += 1) {
    const hour = hours[index] as string;
    // 补跑水线：只有本次最后一小时且没有因 48h 上限截断时，归档水线才算追平；
    // 中间小时全部延迟保留期清理，避免按墙钟/mtime 误删尚未轮到的有效命中分片。
    const caughtUpAfterThis = index === hours.length - 1 && truncated === 0;
    // 单小时失败只影响该小时：记录原因后继续后续小时，避免一个坏分片/坏小时冻结整条归档链。
    // 失败小时未提交（cursor 不推进），其命中分片与待重放队列会由后续归档按迟到归并/重放补上。
    try {
      const outcome = await runHourlyArchive(root, {
        hour,
        now,
        clockStable: stable,
        config,
        runId: `${hour}#scheduler`,
        counts: { gapHours: hours.length - 1 - results.length + truncated },
        deferRetention: !caughtUpAfterThis,
      });
      // 熔断裁剪/时钟告警：写进 .debug.log（结构化可见），并随结果返回给调用方。
      if (outcome.archive.warning !== null && typeof log.warn === 'function')
        log.warn('归档告警', { hour, warning: outcome.archive.warning });
      results.push({
        hour, written: outcome.written, consumedPending: outcome.consumedPending,
        ...(outcome.archive.warning === null ? {} : { warning: outcome.archive.warning }),
      });
    }
    catch (error) {
      results.push({
        hour, written: 0, consumedPending: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { stable, hours, results, truncated, healedCursor };
}

/** 与宿主生命周期绑定：ctx.effect 返回清理函数，插件卸载时停掉定时器。 */
export async function startArchiveLifecycle(
  ctx: Context,
  root: string,
  config: MemoryConfig,
  options: {
    now?: UtcInstant;
    clockStable?: boolean;
    /** 注入日志句柄；省略时自建一份 `<root>/.debug.log` 记录器。 */
    log?: PluginLogger;
  } = {},
): Promise<void> {
  let busy = false;
  let stopped = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  const log = options.log ?? createLogger(root);
  const reportArchiveFailure = createFailureReporter(log, '小时归档失败');
  const reportRecoveryFailure = createFailureReporter(log, '事务恢复失败');
  const runDue = async (): Promise<void> => {
    if (busy || stopped)
      return;
    busy = true;
    try {
      const due = await runDueArchives(root, config, options);
      // 单小时失败已在 runDueArchives 内隔离并返回 error；这里把它写进可见日志。
      for (const item of due.results) {
        if (item.error !== undefined)
          reportArchiveFailure(new Error(item.error), { root, hour: item.hour });
      }
    }
    catch (error) {
      reportArchiveFailure(error, { root });
    }
    finally {
      busy = false;
    }
  };
  // 启动时先恢复未完成事务，再补跑落后的小时。
  // 恢复与归档共用归档锁：以前恢复不持锁，可能与另一进程的写入/归档双写。
  // 恢复失败仍然继续补跑（语义不变），但必须留痕。
  const recoveryNow = options.now ?? new Date().toISOString();
  const recovery = Promise.resolve()
    .then(() => {
      // 根策略不通过时连恢复锁目录都不创建。
      assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
      return withArchiveLock(join(root, '.lock'), {
        runId: `recover-${process.pid}-${Date.now().toString(36)}`,
        pid: process.pid,
        acquiredAt: recoveryNow,
        heartbeatAt: recoveryNow,
      }, {
        now: recoveryNow, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
      }, async () => {
        await recoverTransactions(root);
      });
    })
    .catch(error => { reportRecoveryFailure(error, { root }); })
    // 串行启动链：恢复结束 → 到期归档补跑（含首轮失败记录）→ resolve，
    // 宿主拿到 resolve 后才启动自动导入/整合，避免各自抢锁。
    .then(() => runDue());
  const delay = HOUR_MS - (Date.now() % HOUR_MS) + 1000;
  timeout = setTimeout(() => {
    void runDue();
    interval = setInterval(() => { void runDue(); }, HOUR_MS);
    interval.unref?.();
  }, delay);
  timeout.unref?.();
  ctx.effect(() => () => {
    stopped = true;
    if (timeout !== null)
      clearTimeout(timeout);
    if (interval !== null)
      clearInterval(interval);
  });
  // 恢复（成功或已记录失败）完成后 resolve，宿主可据此把启动期写入排在其后。
  return recovery;
}

/** 归档/恢复/告警的最小日志契约（与 `createLogger` 的返回值兼容）。 */
export interface PluginLogger {
  error(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}

/**
 * 故障必须可见，但不能刷屏。
 *
 * 以前 `catch(() => undefined)` 把归档/恢复的异常完全吞掉：只要 pending.md 或 INDEX.md
 * 里有一行解析不了，每小时归档就都失败、cursor 冻结、命中不强化、pending 永不重放，
 * 而日志里一个字都没有。这里每类故障一个计数器：首次与换错立即记，
 * 之后每 FAILURE_LOG_EVERY 次记一条，次数累计在 data.repeats 里。
 * 只记日志，不改变重试与停止语义；返回是否真的写了日志。
 */
export function createFailureReporter(
  log: PluginLogger,
  label: string,
): (error: unknown, extra?: Record<string, unknown>) => boolean {
  let lastMessage: string | null = null;
  let repeats = 0;
  return (error, extra = {}) => {
    const detail = error === null || error === undefined ? undefined : (error as { message?: unknown }).message;
    const message = typeof detail === 'string' && detail !== '' ? detail : String(error);
    repeats = message === lastMessage ? repeats + 1 : 1;
    lastMessage = message;
    if (repeats !== 1 && repeats % FAILURE_LOG_EVERY !== 0)
      return false;
    log.error(label, { message, repeats, ...extra });
    return true;
  };
}
