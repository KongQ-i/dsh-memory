/**
 * 新增记忆的跨调用配额账本（0.7.2）。
 *
 * `applyQuota` 只能看到当前批次；这里把"本小时/本自然日已新增条数"持久化到
 * `<root>/.quota.json`，使 new_per_hour 与 new_per_day 成为真实的时间窗口限制。
 * 账本写入必须在归档锁内、事务提交成功之后进行。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UtcInstant } from '../contracts.ts';
import { writeFileAtomic } from './atomic.ts';

const LEDGER = '.quota.json';
const DAY_MS = 86_400_000;

export interface QuotaUsage {
  readonly hour: number;
  readonly day: number;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

export async function readQuota(root: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(join(root, LEDGER), 'utf8');
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return [];
    throw error;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  }
  catch {
    throw new TypeError('配额账本不是合法 JSON');
  }
  if (!Array.isArray(data))
    throw new TypeError('配额账本必须是数组');
  return data.filter(item => typeof item === 'string');
}

/** 当前小时与当前自然日（UTC）已新增的条数。 */
export function quotaUsage(timestamps: readonly string[], now: UtcInstant): QuotaUsage {
  const current = Date.parse(now);
  const hourStart = Math.floor(current / 3_600_000) * 3_600_000;
  const dayStart = Math.floor(current / DAY_MS) * DAY_MS;
  let hour = 0;
  let day = 0;
  for (const value of timestamps) {
    const time = Date.parse(value);
    if (!Number.isFinite(time) || time > current)
      continue;
    if (time >= dayStart)
      day += 1;
    if (time >= hourStart)
      hour += 1;
  }
  return { hour, day };
}

export async function readQuotaUsage(root: string, now: UtcInstant): Promise<QuotaUsage> {
  return quotaUsage(await readQuota(root), now);
}

/** 记录一次成功提交的新增条数；顺带清理 24 小时前的旧记录。 */
export async function recordQuotaCreated(root: string, count: number, now: UtcInstant): Promise<void> {
  if (count <= 0)
    return;
  const current = Date.parse(now);
  const kept = (await readQuota(root)).filter(value => {
    const time = Date.parse(value);
    return Number.isFinite(time) && current - time < DAY_MS;
  });
  for (let index = 0; index < count; index += 1)
    kept.push(now);
  await writeFileAtomic(join(root, LEDGER), `${JSON.stringify(kept)}\n`);
}
