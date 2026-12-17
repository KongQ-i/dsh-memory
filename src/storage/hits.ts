/**
 * 命中分片（v6 §5.3）：`hits/<session>/<YYYY-MM-DD-HH>.log`，只追加。
 * 小时键按 UTC 取，与"存储一律 UTC"一致；展示时区只影响报告与界面。
 */
import { readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Hit, UtcInstant } from '../contracts.ts';
import { epochMillis } from '../core/time.ts';
import { validatePathSegment } from '../core/validation.ts';
import { appendFileWithin, mkdirWithinRealRoot, resolveWithinRealRoot, writeFileAtomicWithin } from './containment.ts';
import { parseHitLog, serializeHitLine } from './format.ts';

const HOUR_KEY = /^\d{4}-\d{2}-\d{2}-\d{2}$/;
export const HIT_QUARANTINE_DIR = 'hits/quarantine';
/** 已提交归档但分片可能尚未移走的消费账本；防止崩在提交与搬移之间时重复强化。 */
export const HIT_DRAINED_LEDGER = 'hits/.drained.json';

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export function hitHourKey(at: UtcInstant): string {
  epochMillis(at);
  return `${at.slice(0, 10)}-${at.slice(11, 13)}`;
}

export function hitShardRelative(session: string, hourKey: string): string {
  validatePathSegment(session);
  if (!HOUR_KEY.test(hourKey))
    throw new TypeError('命中分片的小时键无效');
  return `hits/${session}/${hourKey}.log`;
}

export function consumedShardRelative(session: string, hourKey: string): string {
  validatePathSegment(session);
  if (!HOUR_KEY.test(hourKey))
    throw new TypeError('命中分片的小时键无效');
  return `hits/consumed/${session}/${hourKey}.log`;
}

export async function appendHitLine(root: string, hit: Hit): Promise<string> {
  const relative = hitShardRelative(hit.session, hitHourKey(hit.injectedAt));
  // 统一走根包含性校验：hits/<session> 被换成指向根外的链接时拒绝，且不会先在根外建目录。
  await appendFileWithin(root, relative, `${serializeHitLine(hit)}\n`);
  return relative;
}

export async function readHitShard(root: string, session: string, hourKey: string): Promise<readonly Hit[]> {
  const relative = hitShardRelative(session, hourKey);
  try {
    return parseHitLog(await readFile(join(root, relative), 'utf8'), session);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return [];
    throw error;
  }
}

/** 已追加但未消费的分片小时键，升序。 */
export async function listHitShards(root: string, session: string): Promise<readonly string[]> {
  validatePathSegment(session);
  try {
    const names = await readdir(join(root, 'hits', session));
    return names
      .filter(name => name.endsWith('.log') && HOUR_KEY.test(name.slice(0, -'.log'.length)))
      .map(name => name.slice(0, -'.log'.length))
      .sort();
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return [];
    throw error;
  }
}

/** 把分片移入 `hits/consumed/`，返回其中命中条数；分片不存在视为已消费。 */
export async function consumeHitShard(root: string, session: string, hourKey: string): Promise<number> {
  const parentRelative = dirname(consumedShardRelative(session, hourKey));
  try {
    await mkdirWithinRealRoot(root, parentRelative);
    const from = await resolveWithinRealRoot(root, hitShardRelative(session, hourKey));
    const to = await resolveWithinRealRoot(root, consumedShardRelative(session, hourKey));
    try {
      await rename(from, to);
    }
    catch (error) {
      const code = errorCode(error);
      // 目标已存在（上次搬移成功但清理账本失败）：源文件只是残留，删掉源即可；
      // 不能覆盖已消费的目标，否则审计历史会被改写。
      if (code === 'EEXIST' || code === 'EPERM' || code === 'ENOTEMPTY') {
        await rm(from, { force: true });
      }
      else {
        throw error;
      }
    }
    return (await parseHitLog(await readFile(to, 'utf8'), session)).length;
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return 0;
    throw error;
  }
}

export interface QuarantineResult {
  readonly relative: string;
  readonly absolute: string;
}

/**
 * 把解析失败的命中分片整份移入隔离区并写一份不含原文的说明。
 * 隔离动作本身必须成功：先原子 rename 走坏分片，再写 reason 侧车；
 * 任一步失败都抛错，让调用方如实记录「隔离失败、稍后重试」而不是假装已处理。
 */
export async function quarantineHitShard(
  root: string,
  session: string,
  hourKey: string,
  at: UtcInstant,
  reason: string,
): Promise<QuarantineResult> {
  validatePathSegment(session);
  if (!HOUR_KEY.test(hourKey))
    throw new TypeError('命中分片的小时键无效');
  const from = join(root, hitShardRelative(session, hourKey));
  const dir = join(root, HIT_QUARANTINE_DIR, session);
  await mkdirWithinRealRoot(root, `${HIT_QUARANTINE_DIR}/${session}`);
  let name = `${hourKey}.log`;
  let dest = join(dir, name);
  // 同名隔离件已存在（极少见：上一次隔离后源又被写回）：用确定性后缀避免覆盖证据。
  for (let attempt = 1; attempt <= 100; attempt += 1) {
    try {
      await readFile(dest);
      name = `${hourKey}.${attempt}.log`;
      dest = join(dir, name);
    }
    catch (error) {
      if (errorCode(error) === 'ENOENT')
        break;
      throw error;
    }
  }
  await rename(from, dest);
  try {
    await writeFileAtomicWithin(root, `${HIT_QUARANTINE_DIR}/${session}/${name}.reason.json`, `${JSON.stringify({
      session, hour: hourKey, quarantinedAt: at, reason: reason.slice(0, 120),
    }, null, 2)}\n`);
  }
  catch (error) {
    // 侧车写失败：尽量把分片放回原位，避免「移走了却没有留证」。
    await rename(dest, from).catch(() => undefined);
    throw error;
  }
  return { relative: `${HIT_QUARANTINE_DIR}/${session}/${name}`, absolute: dest };
}

export function drainedKey(session: string, hourKey: string): string {
  return `${session}/${hourKey}`;
}

export interface DrainedLedger {
  readonly keys: ReadonlySet<string>;
  readonly raw: string | null;
}

/** 读取消费账本；缺失或损坏时按空账本处理（最坏只会多隔离/重复不可避，且不复用坏数据）。 */
export async function readDrainedLedger(root: string): Promise<DrainedLedger> {
  let raw: string | null = null;
  try {
    raw = await readFile(join(root, HIT_DRAINED_LEDGER), 'utf8');
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return { keys: new Set(), raw: null };
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed))
      return { keys: new Set(), raw };
    return { keys: new Set(parsed.filter((item): item is string => typeof item === 'string')), raw };
  }
  catch {
    return { keys: new Set(), raw };
  }
}

export function renderDrainedLedger(keys: ReadonlySet<string>): string {
  return `${JSON.stringify([...keys].sort())}\n`;
}

/**
 * 补齐「已提交归档但命中分片还没搬走」的残留（M5b）：
 * 消费账本里记着的分片只做幂等搬移，搬移成功或分片已不存在就从账本移除；
 * 搬移失败（I/O）保留账目，下次恢复/归档再试，绝不重复强化。
 */
export async function settleDrainedShards(root: string): Promise<string[]> {
  const ledger = await readDrainedLedger(root);
  if (ledger.keys.size === 0) {
    // 空账本（或文件不存在）时无需写盘。
    return [];
  }
  const remaining = new Set(ledger.keys);
  const settled: string[] = [];
  for (const key of ledger.keys) {
    const slash = key.indexOf('/');
    if (slash <= 0) {
      remaining.delete(key);
      continue;
    }
    const session = key.slice(0, slash);
    const hourKey = key.slice(slash + 1);
    if (!HOUR_KEY.test(hourKey) || !/^[A-Za-z0-9._-]{1,64}$/.test(session)) {
      remaining.delete(key);
      continue;
    }
    try {
      await consumeHitShard(root, session, hourKey);
      remaining.delete(key);
      settled.push(key);
    }
    catch {
      // 搬移失败：保留账目防止下一轮重复强化。
    }
  }
  if (remaining.size !== ledger.keys.size)
    await writeFileAtomicWithin(root, HIT_DRAINED_LEDGER, renderDrainedLedger(remaining));
  return settled;
}
