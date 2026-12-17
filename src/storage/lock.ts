/**
 * 归档锁（v6 §7.4 的 `.lock/` 目录）。
 *
 * 获取是 `mkdir` 的原子性：目录已存在即视为被占用。过期抢占先把 `owner.json`
 * `rename` 到唯一旁路名——rename 只有一个进程会成功，避免两个进程同时清理同一把锁。
 *
 * 0.7.2 修复：
 *   - 释放不再"读 runId → rm -r"：先把 owner.json 原子 rename 走，复核 runId，
 *     再只删旁路文件并对空目录做 rmdir；这样锁过期被别的进程抢占后，
 *     原持有者不会把新锁连同 owner.json 一起删掉。
 *   - `withArchiveLock` 在持锁期间按 lock_heartbeat_s 续期，长任务不再被误判为过期。
 *
 * 1.3.7 修复（此前三个场景会让所有写入永久瘫痪，且没有任何自愈路径）：
 *   - 抢占用的旁路文件名不再拼 runId：归档的 runId 形如 `2026-12-07T10:00:00.000Z#scheduler`，
 *     含 `:`，Windows 下 rename 必然失败并被吞掉 → 过期锁永远抢不下来。
 *   - 「目录在但 owner.json 不存在」（mkdir 与写 owner 之间崩溃）和
 *     「目录里残留原子写临时文件」都按目录 mtime 回收，不再无限报「锁被其他进程持有」。
 *   - 心跳写入前重新确认 owner.json 仍是自己那一份（先 rename 走再写回），
 *     避免睡眠/GC 卡顿后把新持有者的记录覆盖掉造成双写。
 *   - `withArchiveLock` 提供 `assertHeld()`，长任务在关键写入前可复核自己仍持锁。
 *
 * 1.3.8 修复：
 *   - `releaseLock` 读到 ENOENT 就收工，而心跳正好把 `owner.json` rename 到旁路名再写回，
 *     窗口里释放直接失败、没人 rmdir，留下「目录在 + owner.json 有效」的僵尸锁
 *     （实测 240 次里 189 次复现）。现在先 5ms×10 短重试，并认旁路名里的记录；
 *     重试用尽只有在确认没有有效 owner 也没有活跃心跳痕迹时才清目录。
 *   - `owner.json` 内容损坏（torn JSON / 字段不符）以前把 TypeError 一路抛到 `acquireLock`，
 *     所有写入永久瘫痪。现在按「无锁」处理：先把损坏记录 rename 到 `owner.corrupt-<uuid>.json`
 *     （保留目录 mtime），再交给 mtime + TTL 的回收逻辑自愈。
 *
 * 2.1.3 修复（并发心跳 / 非法记录）：
 *   - 同一把锁的 `heartbeatLock` 按 lockDir 串行化：并发心跳不再在 rename 窗口里
 *     互相撞车返回 null（锁其实仍被自己持有）。
 *   - `withArchiveLock` 的心跳改为「上一次完成后再排下一次」，慢磁盘或事件循环阻塞
 *     时不会叠出一串重叠心跳；收到 null 先用 `isHeldBy` 复核是否真的丢锁。
 *   - 心跳的真实异常不再被 `.catch(() => undefined)` 吞掉：记录并打日志，`assertHeld`
 *     会把它抛出来。
 *   - `acquireLock` 写盘前用与 `parseLockRecord` 相同的规则校验记录，非法 runId /
 *     字段直接返回失败，不创建目录、更不会写出马上被判损坏的 owner.json。
 *
 * 未实现：跨机器文件锁（NFS/SMB 语义不同）、持锁超限的强制中断。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, utimes } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { UtcInstant } from '../contracts.ts';
import { elapsedHours } from '../core/time.ts';
import { writeFileAtomic } from './atomic.ts';

export interface LockRecord {
  readonly runId: string;
  readonly pid: number;
  readonly acquiredAt: UtcInstant;
  readonly heartbeatAt: UtcInstant;
  /** 本次持锁的不可复用随机代际令牌（L6：防止同 runId 重试/抢占后的 ABA 误释放）。 */
  readonly token?: string;
}

export interface LockResult {
  readonly ok: boolean;
  readonly reclaimed: boolean;
}

const RUN_ID = /^[A-Za-z0-9.:+#_~-]{1,128}$/;
/** 正在释放的锁目录：心跳回调在释放开始后必须立刻停止写入。 */
const releasing = new Set<string>();

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/** 严格大于 ttl 才算过期；恰好等于仍然有效。 */
export function isLockStale(record: LockRecord, now: UtcInstant, ttlSeconds: number): boolean {
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)
    throw new RangeError('锁有效期必须为正数');
  return elapsedHours(now, record.heartbeatAt) * 3600 > ttlSeconds;
}

export function touchLock(record: LockRecord, at: UtcInstant): LockRecord {
  if (elapsedHours(at, record.heartbeatAt) < 0)
    throw new RangeError('心跳时间不得倒退');
  return { ...record, heartbeatAt: at };
}

export function parseLockRecord(text: string): LockRecord {
  let data: unknown;
  try {
    data = JSON.parse(text);
  }
  catch {
    throw new TypeError('锁记录不是合法 JSON');
  }
  if (typeof data !== 'object' || data === null)
    throw new TypeError('锁记录必须是对象');
  const record = data as Record<string, unknown>;
  const keys = ['runId', 'pid', 'acquiredAt', 'heartbeatAt'];
  const hasToken = Object.hasOwn(record, 'token');
  if (Object.keys(record).length !== (hasToken ? keys.length + 1 : keys.length)
    || !keys.every(key => Object.hasOwn(record, key))) {
    throw new TypeError('锁记录字段不符合契约');
  }
  if (typeof record.runId !== 'string' || !RUN_ID.test(record.runId))
    throw new TypeError('锁记录的 runId 无效');
  if (!Number.isSafeInteger(record.pid) || (record.pid as number) <= 0)
    throw new TypeError('锁记录的 pid 无效');
  if (typeof record.acquiredAt !== 'string' || typeof record.heartbeatAt !== 'string') {
    throw new TypeError('锁记录的时间字段必须是字符串');
  }
  // 时间格式交给 elapsedHours 校验，避免重复实现。
  if (elapsedHours(record.heartbeatAt, record.acquiredAt) < 0) {
    throw new TypeError('锁记录的心跳时间早于获取时间');
  }
  if (hasToken && (typeof record.token !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(record.token)))
    throw new TypeError('锁记录的 token 无效');
  return {
    runId: record.runId,
    pid: record.pid as number,
    acquiredAt: record.acquiredAt,
    heartbeatAt: record.heartbeatAt,
    ...(hasToken ? { token: record.token as string } : {}),
  };
}

function ownerPath(lockDir: string): string {
  return join(lockDir, 'owner.json');
}

/**
 * 把记录序列化成可写盘的 owner.json 内容；不符合 parseLockRecord 契约时返回 null。
 *
 * 以前 acquireLock 直接把调用方给的 record 原样 JSON.stringify 写盘：空的、超长的或
 * 含 Windows 非法字符的 runId 能拿到 ok:true，下一次 heartbeat/readRecord 却把它当
 * 损坏记录隔离，锁目录停在「无 owner」状态。这里先过一遍与读取端完全相同的校验，
 * 保证写下去的东西一定读得回来。
 */
function serializeLockRecord(record: LockRecord): string | null {
  let text: string;
  try {
    // 调用方没给 token 时由锁层生成一个；之后每次心跳/释放都用同一个代际令牌核对。
    const withToken: LockRecord = record.token === undefined ? { ...record, token: randomUUID() } : record;
    text = JSON.stringify(withToken);
  }
  catch {
    return null;
  }
  if (typeof text !== 'string')
    return null;
  try {
    const parsed = parseLockRecord(text);
    return `${JSON.stringify(parsed)}\n`;
  }
  catch {
    return null;
  }
}

/**
 * 旁路文件名只由随机 UUID 组成，绝不拼 runId：
 * runId 允许含 `:`（归档的 runId 就含），而 Windows 文件名不允许 `:`，
 * 拼进去会让 rename 静默失败、过期锁永远抢不下来。
 */
function asidePath(lockDir: string, kind: string): string {
  return join(lockDir, `owner.${kind}.${randomUUID()}`);
}

/** 心跳把 owner.json 挪到 `owner.beat.<uuid>` 后再写回，这个窗口里 readRecord 会看到「无 owner」。 */
const BEAT_PREFIX = 'owner.beat.';
/** 释放时等心跳窗口过去：5ms × 10 = 50ms，远小于 lock_ttl_s。 */
const RELEASE_RETRY_MS = 5;
const RELEASE_RETRY_ATTEMPTS = 10;
/** 迟到的心跳写回后允许再移走并重清几次，避免最后一步又变成僵尸锁。 */
const RELEASE_CLEAR_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}

/** 损坏记录的隔离名：只含 UUID，不含 Windows 非法字符。 */
function corruptPath(lockDir: string): string {
  return join(lockDir, `owner.corrupt-${randomUUID()}.json`);
}

/**
 * 把解析失败的 owner.json 挪到旁路名，并**保留目录 mtime**：
 * 回收判定看的是「这把锁有多旧」，隔离动作若把 mtime 刷成现在，
 * 损坏锁又要再等一个 TTL 才回收，等于把永久瘫痪缩短成 90 秒卡顿。
 */
async function quarantineCorruptRecord(lockDir: string): Promise<boolean> {
  let times: { atime: Date; mtime: Date } | null = null;
  try {
    const info = await stat(lockDir);
    times = { atime: info.atime, mtime: info.mtime };
  }
  catch {
    times = null;
  }
  const moved = await rename(ownerPath(lockDir), corruptPath(lockDir))
    .then(() => true)
    .catch(() => false);
  if (!moved)
    return false;
  if (times !== null)
    await utimes(lockDir, times.atime, times.mtime).catch(() => undefined);
  return true;
}

async function readRecord(lockDir: string): Promise<LockRecord | null> {
  let text: string;
  try {
    text = await readFile(ownerPath(lockDir), 'utf8');
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null;
    throw error;
  }
  try {
    return parseLockRecord(text);
  }
  catch (error) {
    // 损坏记录按「无锁」处理并隔离：JSON 残缺 / 字段不符以前会一路抛到 acquireLock，
    // 让所有写入永久瘫痪（torn JSON、多字段、字段改名三种都无回收路径）。
    // 隔离后走的是「目录在但没有 owner.json」那套 mtime + TTL 回收逻辑，可自愈。
    const moved = await quarantineCorruptRecord(lockDir);
    console.warn(`[dsh-memory][lock] owner.json 无法解析，按损坏锁隔离${moved ? '' : '（隔离失败）'}：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * 找「正在心跳、被临时挪到旁路名」的 owner 记录。
 * 只认 `owner.beat.*`：`owner.stale.*` 是被抢占者的记录，`owner.releasing.*` 属于别的释放流程，
 * 都不属于本次释放，误认会把别人的锁删掉。
 */
async function readAsideRecord(lockDir: string): Promise<{ record: LockRecord; path: string } | null> {
  let names: string[];
  try {
    names = await readdir(lockDir);
  }
  catch {
    return null;
  }
  for (const name of names) {
    if (!name.startsWith(BEAT_PREFIX))
      continue;
    try {
      const path = join(lockDir, name);
      return { record: parseLockRecord(await readFile(path, 'utf8')), path };
    }
    catch {
      // 心跳写了一半、或旁路名里不是记录：继续找下一个。
    }
  }
  return null;
}

/** 目录里除 owner.json 之外的东西：原子写残留的临时文件、被抢占时留下的旁路文件。 */
async function listResidue(lockDir: string): Promise<string[]> {
  try {
    const { readdir } = await import('node:fs/promises');
    return (await readdir(lockDir)).filter(name => name !== 'owner.json');
  }
  catch {
    return [];
  }
}

/**
 * 清理一把已经没有 owner 的锁目录：删掉残留文件，再 rmdir。
 * 目录里若已有新持有者写入，则保留不动（rmdir 会 ENOTEMPTY）。
 */
async function clearEmptyLock(lockDir: string, aside: string | null): Promise<boolean> {
  if (aside !== null)
    await rm(aside, { force: true }).catch(() => undefined);
  try {
    await rmdir(lockDir);
    return true;
  }
  catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT')
      return true;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST')
      throw error;
  }
  // ENOTEMPTY：目录里还有东西。若已确认没有 owner.json（调用方刚刚 rename 走了），
  // 剩下的只可能是原子写残留的临时文件或旁路文件，逐个清掉再 rmdir。
  // 没有这一步，残留一个 .owner.json.<uuid>.tmp 就会让锁永久卡死。
  if (await readRecord(lockDir) !== null)
    return false;
  for (const name of await listResidue(lockDir)) {
    const from = join(lockDir, name);
    const side = asidePath(lockDir, 'residue');
    const moved = await rename(from, side).then(() => true).catch(() => false);
    if (moved)
      await rm(side, { force: true }).catch(() => undefined);
  }
  try {
    await rmdir(lockDir);
    return true;
  }
  catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT')
      return true;
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST')
      throw error;
    return false;
  }
}

/**
 * 目录存在但没有 owner.json（崩溃在 mkdir 与写 owner 之间，或残留了临时文件）。
 * 按目录 mtime 判定是否已超过 TTL，超过就回收；否则视为「别人正在建锁」，不抢。
 */
async function reclaimOrphanLock(lockDir: string, now: UtcInstant, ttlSeconds: number): Promise<boolean> {
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(lockDir)).mtimeMs;
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return true;
    throw error;
  }
  const ageSeconds = (Date.parse(now) - mtimeMs) / 1000;
  if (!Number.isFinite(ageSeconds) || ageSeconds <= ttlSeconds)
    return false;
  // 过期了：把残留文件逐个移走再删，避免误删别人刚写的 owner.json。
  for (const name of await listResidue(lockDir)) {
    if (name === 'owner.json')
      continue;
    const from = join(lockDir, name);
    const aside = asidePath(lockDir, 'orphan');
    const moved = await rename(from, aside).then(() => true).catch(() => false);
    if (moved)
      await rm(aside, { force: true }).catch(() => undefined);
  }
  await clearEmptyLock(lockDir, null);
  return true;
}

export async function acquireLock(
  lockDir: string,
  record: LockRecord,
  now: UtcInstant,
  ttlSeconds: number,
): Promise<LockResult> {
  // 写盘前按读取端同一套规则校验：非法记录直接失败，不 mkdir、不覆盖现有 owner。
  const serialized = serializeLockRecord(record);
  if (serialized === null)
    return { ok: false, reclaimed: false };
  let reclaimed = false;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    let created = false;
    try {
      await mkdir(lockDir);
      created = true;
    }
    catch (error) {
      if (errorCode(error) !== 'EEXIST')
        throw error;
    }
    if (created) {
      try {
        await writeFileAtomic(ownerPath(lockDir), serialized);
        return { ok: true, reclaimed };
      }
      catch (error) {
        await rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
    const current = await readRecord(lockDir);
    if (current === null) {
      // 目录在但没有 owner：要么别人正在建锁，要么是崩溃残留。按年龄回收。
      if (await reclaimOrphanLock(lockDir, now, ttlSeconds)) {
        reclaimed = true;
        continue;
      }
      return { ok: false, reclaimed };
    }
    if (!isLockStale(current, now, ttlSeconds))
      return { ok: false, reclaimed: false };
    // rename 是原子的：并发抢占时只有一个进程能把 owner.json 移走。
    const aside = asidePath(lockDir, 'stale');
    const moved = await rename(ownerPath(lockDir), aside).then(() => true).catch(() => false);
    if (!moved)
      continue;
    // 只有真的把目录清空了才算抢占成功；清不掉就放回去，免得锁凭空消失。
    if (!(await clearEmptyLock(lockDir, aside))) {
      await rename(aside, ownerPath(lockDir)).catch(() => undefined);
      return { ok: false, reclaimed };
    }
    reclaimed = true;
  }
  return { ok: false, reclaimed };
}

/**
 * 解析「当前这把锁的 owner 记录」：正常读 owner.json；读不到就短重试，
 * 并处理「记录正被心跳放在旁路名里」的情况——把它还原成 owner.json，
 * 回到单一路径，避免释放流程和心跳各持一份文件互抢。
 * 返回 null 表示重试用尽仍没有可解析的记录。
 */
async function resolveReleasableRecord(lockDir: string): Promise<LockRecord | null> {
  for (let attempt = 0; attempt <= RELEASE_RETRY_ATTEMPTS; attempt += 1) {
    if (attempt > 0)
      await sleep(RELEASE_RETRY_MS);
    const own = await readRecord(lockDir);
    if (own !== null)
      return own;
    // 读不到 owner.json 时，记录可能正被心跳放在旁路名里：还原成 owner.json，
    // 回到单一路径（别人的记录也照原样放回，不能因为一次释放动作让别人「丢锁」）。
    const aside = await readAsideRecord(lockDir);
    if (aside !== null) {
      const restored = await rename(aside.path, ownerPath(lockDir)).then(() => true).catch(() => false);
      if (restored) {
        const back = await readRecord(lockDir);
        if (back !== null)
          return back;
      }
    }
  }
  return null;
}

/** 记录是否属于调用方：runId 必须一致；调用方带 token 时还要求代际一致（缺 token 的旧记录只比 runId）。 */
function matchesOwner(record: LockRecord | null, runId: string, token?: string): record is LockRecord {
  if (record === null || record.runId !== runId)
    return false;
  if (token !== undefined && record.token !== undefined && record.token !== token)
    return false;
  return true;
}

/** 只有持有者能释放；runId/代际 token 不匹配时保留锁不动。 */
export async function releaseLock(lockDir: string, runId: string, token?: string): Promise<boolean> {
  releasing.add(lockDir);
  try {
    // 心跳期间 owner.json 被 rename 到旁路名再写回，这段窗口里 readRecord 返回 null。
    // 以前这里直接 return false 收工，于是没人 rmdir，留下「目录在 + owner.json 有效」的
    // 僵尸锁，lock_ttl_s 内所有写入都报「归档锁被其他进程持有」。现在先短重试。
    const current = await resolveReleasableRecord(lockDir);
    if (current === null) {
      // 重试用尽仍没有可解析的 owner：只有确认目录里既没有有效记录、
      // 也没有活跃心跳痕迹时才清目录，绝不误删别人的锁。
      if (await readAsideRecord(lockDir) !== null)
        return false;
      return await clearEmptyLock(lockDir, null);
    }
    if (!matchesOwner(current, runId, token))
      return false;
    for (let attempt = 0; attempt < RELEASE_CLEAR_ATTEMPTS; attempt += 1) {
      // 原子地把记录移出目录：此后即便被抢占，删掉的也只是自己那份 sidecar。
      const aside = asidePath(lockDir, 'releasing');
      const moved = await rename(ownerPath(lockDir), aside).then(() => true).catch(() => false);
      if (!moved) {
        // 心跳迟到一次 rename，owner.json 又不在原位：重新解析后继续。
        const again = await resolveReleasableRecord(lockDir);
        if (!matchesOwner(again, runId, token))
          return false;
        continue;
      }
      let relocated: LockRecord | null = null;
      try {
        relocated = parseLockRecord(await readFile(aside, 'utf8'));
      }
      catch {
        relocated = null;
      }
      if (!matchesOwner(relocated, runId, token)) {
        await rename(aside, ownerPath(lockDir)).catch(() => undefined);
        return false;
      }
      if (await clearEmptyLock(lockDir, aside))
        return true;
      // 迟到的写回又放了一份 owner.json（心跳可能已跨过 releasing 检查）；仍是自己的就再来一次。
      const again = await readRecord(lockDir);
      if (!matchesOwner(again, runId, token))
        return false;
    }
    return false;
  }
  finally {
    releasing.delete(lockDir);
  }
}

/** 同一把锁的心跳串行队列：并发心跳按调用顺序依次执行，不共享 owner.json 旁路窗口。 */
const heartbeatQueues = new Map<string, Promise<void>>();

async function serializeHeartbeat<T>(lockDir: string, task: () => Promise<T>): Promise<T> {
  const key = resolve(lockDir);
  const previous = heartbeatQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  const tail = previous.catch(() => undefined).then(() => gate);
  heartbeatQueues.set(key, tail);
  try {
    await previous.catch(() => undefined);
    return await task();
  }
  finally {
    release();
    if (heartbeatQueues.get(key) === tail)
      heartbeatQueues.delete(key);
  }
}

/**
 * 只有持有者能续期；返回更新后的记录，非持有者得到 null。
 *
 * 写回之前先把自己那份 owner.json 原子地 rename 走再写新记录：
 * 如果锁已被别人抢占，rename 会失败（文件已不是我们的），就不会覆盖新持有者的记录。
 *
 * 同一把锁的并发调用会排队：以前两个心跳同时读到旧记录，先 rename 的那个把 owner.json
 * 挪走后，后一个 rename 失败返回 null——调用方据此误判「锁被抢占」，其实锁还在自己手里。
 */
export async function heartbeatLock(lockDir: string, runId: string, at: UtcInstant, token?: string): Promise<LockRecord | null> {
  if (releasing.has(lockDir))
    return null;
  return serializeHeartbeat(lockDir, () => heartbeatLockNow(lockDir, runId, at, token));
}

async function heartbeatLockNow(lockDir: string, runId: string, at: UtcInstant, token?: string): Promise<LockRecord | null> {
  if (releasing.has(lockDir))
    return null;
  const current = await readRecord(lockDir);
  if (releasing.has(lockDir))
    return null;
  if (!matchesOwner(current, runId, token))
    return null;
  // 墙钟回拨：心跳时间早于记录里的上次心跳时不做倒退的 touchLock（那会让长事务被误判丢锁），
  // 保持记录不变直接返回；回拨期间 now 更早，TTL 判定也不会把锁误判过期（L6）。
  if (elapsedHours(at, current.heartbeatAt) < 0)
    return current;
  const next = touchLock(current, at);
  if (releasing.has(lockDir))
    return null;
  const aside = asidePath(lockDir, 'beat');
  const moved = await rename(ownerPath(lockDir), aside).then(() => true).catch(() => false);
  if (!moved)
    return null;
  if (releasing.has(lockDir)) {
    await rename(aside, ownerPath(lockDir)).catch(() => undefined);
    return null;
  }
  // 移走之后复核仍是自己的记录：否则说明被抢占，放回去不动。
  let relocated: LockRecord | null = null;
  try {
    relocated = parseLockRecord(await readFile(aside, 'utf8'));
  }
  catch {
    relocated = null;
  }
  if (!matchesOwner(relocated, runId, token)) {
    await rename(aside, ownerPath(lockDir)).catch(() => undefined);
    return null;
  }
  try {
    await writeFileAtomic(ownerPath(lockDir), `${JSON.stringify(next)}\n`);
  }
  catch (error) {
    await rename(aside, ownerPath(lockDir)).catch(() => undefined);
    throw error;
  }
  await rm(aside, { force: true }).catch(() => undefined);
  return next;
}

/** 当前锁是否仍由 runId 持有。 */
export async function isHeldBy(lockDir: string, runId: string, token?: string): Promise<boolean> {
  if (releasing.has(lockDir))
    return false;
  const current = await readRecord(lockDir);
  return matchesOwner(current, runId, token);
}

export interface WithLockOptions {
  readonly now: UtcInstant;
  readonly ttlSeconds: number;
  readonly heartbeatSeconds?: number;
  /** 锁被占用时最多等待多少毫秒再放弃；省略/0 保持「立即失败」的旧行为。 */
  readonly waitMs?: number;
  /** 等待期间重试间隔毫秒，默认 25ms。 */
  readonly retryMs?: number;
  /** 宿主卸载/取消等待的回调：返回 true 时停止继续抢锁（避免插件已卸载仍在后台重试）。 */
  readonly shouldStop?: () => boolean;
}

export const LOCK_BUSY_MESSAGE = '归档锁被其他进程持有';

export function isLockBusyError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(LOCK_BUSY_MESSAGE);
}

/**
 * 统一的持锁执行入口：取锁 → 按 heartbeatSeconds 续期 → 执行 → 停心跳 → 释放。
 * 所有写入路径都必须走这里，避免长任务被 TTL 抢占后形成双写。
 *
 * `fn` 收到 `assertHeld()`：长任务在关键写入前复核自己仍持锁，被抢占就立刻中止。
 */
export async function withArchiveLock<T>(
  lockDir: string,
  record: LockRecord,
  options: WithLockOptions,
  fn: (assertHeld: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const ttlSeconds = options.ttlSeconds;
  // 本次持锁的代际令牌随 record 一起写进 owner.json；之后心跳/复核/释放都带上它，
  // 即使同一 runId 的旧持有者在被抢占后又醒来，也不能续期/释放新持有者的锁（L6）。
  const owned: LockRecord = record.token === undefined ? { ...record, token: randomUUID() } : record;
  if (options.shouldStop?.() === true)
    throw new Error(LOCK_BUSY_MESSAGE);
  let lock = await acquireLock(lockDir, owned, options.now, ttlSeconds);
  const waitMs = typeof options.waitMs === 'number' && Number.isFinite(options.waitMs) && options.waitMs > 0
    ? options.waitMs : 0;
  if (!lock.ok && waitMs > 0) {
    const retryMs = typeof options.retryMs === 'number' && Number.isFinite(options.retryMs) && options.retryMs > 0
      ? options.retryMs : 25;
    const deadline = Date.now() + waitMs;
    for (;;) {
      if (options.shouldStop?.() === true)
        break;
      const remaining = deadline - Date.now();
      if (remaining <= 0)
        break;
      await sleep(Math.min(retryMs, remaining));
      lock = await acquireLock(lockDir, owned, options.now, ttlSeconds);
      if (lock.ok)
        break;
    }
  }
  if (!lock.ok)
    throw new Error(LOCK_BUSY_MESSAGE);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const flights = new Set<Promise<void>>();
  let lost: Error | null = null;
  let heartbeatError: Error | null = null;
  const heartbeatMs = Math.max(250, Math.floor((options.heartbeatSeconds ?? ttlSeconds / 4) * 1000));
  const noteError = (error: unknown): void => {
    const detail = error instanceof Error ? error : new Error(String(error));
    const isNew = heartbeatError === null || heartbeatError.message !== detail.message;
    heartbeatError = detail;
    if (isNew)
      console.warn(`[dsh-memory][lock] 心跳失败：${detail.message}`);
  };
  // 上一次心跳完成后再排下一次：慢磁盘 / 事件循环阻塞时不会叠出一串并发心跳。
  const beat = async (): Promise<void> => {
    if (stopped || releasing.has(lockDir))
      return;
    try {
      // 心跳失败/回拨日志里的标识仍用 runId；token 仅用于所有权比对。
      const next = await heartbeatLock(lockDir, owned.runId, new Date().toISOString(), owned.token);
      if (next === null) {
        if (stopped || releasing.has(lockDir))
          return;
        // null 未必是丢锁（并发 / 旁路窗口 / 释放竞争都会返回 null）：先复核真实持有状态。
        const held = await isHeldBy(lockDir, owned.runId, owned.token);
        if (!held && !stopped && !releasing.has(lockDir))
          lost = new Error('归档锁已被其他进程抢占');
      }
    }
    catch (error) {
      // 以前 `.catch(() => undefined)` 把真实 I/O 错误吞了；必须留痕并让 assertHeld 抛出。
      noteError(error);
    }
  };
  const scheduleNext = (): void => {
    if (stopped)
      return;
    timer = setTimeout(() => {
      timer = null;
      if (stopped)
        return;
      const task = beat()
        .catch(error => { noteError(error); })
        .finally(() => {
          flights.delete(task);
          scheduleNext();
        });
      flights.add(task);
    }, heartbeatMs);
    timer.unref?.();
  };
  if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
    scheduleNext();
  }
  const assertHeld = async (): Promise<void> => {
    if (lost !== null)
      throw lost;
    if (heartbeatError !== null)
      throw heartbeatError;
    if (!(await isHeldBy(lockDir, owned.runId, owned.token)))
      throw new Error('归档锁已被其他进程抢占');
    if (lost !== null)
      throw lost;
    if (heartbeatError !== null)
      throw heartbeatError;
  };
  try {
    return await fn(assertHeld);
  }
  finally {
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    await Promise.allSettled([...flights]);
    await releaseLock(lockDir, owned.runId, owned.token);
  }
}

/**
 * 自动任务（每日导入/整合）的互斥域：marker 判重、执行、写回都在同一把命名锁内，
 * 避免两个进程/两次启动同时通过「今天还没跑过」检查而重复执行（M5c）。
 */
export async function withNamedLock<T>(
  root: string,
  name: string,
  config: { readonly lock_ttl_s: number; readonly lock_heartbeat_s: number },
  now: UtcInstant,
  task: () => Promise<T>,
  options: { readonly waitMs?: number; readonly retryMs?: number; readonly shouldStop?: () => boolean } = {},
): Promise<T> {
  return withArchiveLock(join(root, `.${name}.lock`), {
    runId: `task-${name}-${randomUUID()}`, pid: process.pid, acquiredAt: now, heartbeatAt: now,
  }, {
    now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
    waitMs: options.waitMs ?? 10_000, retryMs: options.retryMs ?? 50,
    ...(options.shouldStop === undefined ? {} : { shouldStop: options.shouldStop }),
  }, async () => task());
}
