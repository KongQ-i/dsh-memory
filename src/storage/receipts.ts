/**
 * 已消费事件的去重账本。
 *
 * 命中分片按小时聚合，同一份 session 日志被重放时不能重复计数，所以用一个稳定的
 * receipt key（`<session>:<seq>`）记账。读-改-写不是原子的：调用方必须在
 * `storage/lock.ts` 的归档锁内使用。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { mkdirWithinRealRoot, writeFileAtomicWithin } from './containment.ts';

const LEDGER = 'hits/.receipts.json';
const RECEIPT = /^[A-Za-z0-9._-]{1,64}:\d{1,12}$/;

export type ReceiptLedger = Readonly<Record<string, string>>;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export async function readReceipts(root: string): Promise<ReceiptLedger> {
  try {
    const text = await readFile(join(root, LEDGER), 'utf8');
    let data: unknown;
    try {
      data = JSON.parse(text);
    }
    catch {
      throw new TypeError('receipt 账本不是合法 JSON');
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw new TypeError('receipt 账本必须是对象');
    }
    return data as ReceiptLedger;
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return {};
    throw error;
  }
}

async function writeLedger(root: string, ledger: ReceiptLedger): Promise<void> {
  await mkdirWithinRealRoot(root, 'hits');
  await writeFileAtomicWithin(root, LEDGER, `${JSON.stringify(ledger)}\n`);
}

/** 首次占用返回 true；已占用返回 false，调用方据此跳过重复计数。 */
export async function claimReceipt(root: string, key: string, at: string): Promise<boolean> {
  if (!RECEIPT.test(key))
    throw new TypeError('receipt key 无效');
  const ledger = { ...await readReceipts(root) };
  if (Object.hasOwn(ledger, key))
    return false;
  ledger[key] = at;
  await writeLedger(root, ledger);
  return true;
}

/** 写分片失败时撤销占用，避免事件被永久跳过。 */
export async function releaseReceipt(root: string, key: string): Promise<boolean> {
  if (!RECEIPT.test(key))
    throw new TypeError('receipt key 无效');
  const ledger = { ...await readReceipts(root) };
  if (!Object.hasOwn(ledger, key))
    return false;
  delete ledger[key];
  await writeLedger(root, ledger);
  return true;
}

/**
 * 按时间裁剪回执账本（L3）：删除时间戳早于保留期的条目，返回删除条数。
 * 不能按会话水位随便删：只按记录时间，保留期内的事件重放仍能去重。
 */
export async function pruneReceipts(root: string, keepMs: number, nowMs: number): Promise<number> {
  if (!Number.isFinite(keepMs) || keepMs < 0)
    return 0;
  const ledger = await readReceipts(root);
  const next: Record<string, string> = {};
  let removed = 0;
  for (const [key, at] of Object.entries(ledger)) {
    const time = Date.parse(at);
    if (Number.isFinite(time) && nowMs - time > keepMs) {
      removed += 1;
      continue;
    }
    next[key] = at;
  }
  if (removed > 0)
    await writeLedger(root, next);
  return removed;
}
