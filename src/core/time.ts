import type { UtcInstant } from '../contracts.ts';

export const HOUR_MS = 3_600_000;

export function epochMillis(value: UtcInstant): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    throw new TypeError('时间必须为 UTC RFC 3339');
  }
  const millis = Date.parse(value);
  const canonical = value.includes('.') ? value : value.replace('Z', '.000Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== canonical) {
    throw new TypeError('时间无效');
  }
  return millis;
}

export function elapsedHours(now: UtcInstant, since: UtcInstant): number {
  return (epochMillis(now) - epochMillis(since)) / HOUR_MS;
}

/**
 * 把任意 UTC 时刻归一到所在整点（UTC）。
 *
 * 事务 hour、cursor、命中分片小时键必须共用同一个粒度；之前写入侧直接把
 * `new Date().toISOString()` 当成 hour，导致 cursor 与分片键永远对不上。
 */
export function archiveHour(at: UtcInstant): UtcInstant {
  const millis = epochMillis(at);
  return new Date(Math.floor(millis / HOUR_MS) * HOUR_MS).toISOString();
}

export interface ClockSample {
  readonly wall: UtcInstant;
  readonly monotonicMs: number;
}

export function hasClockJump(previous: ClockSample | null, current: ClockSample): boolean {
  epochMillis(current.wall);
  if (!Number.isFinite(current.monotonicMs) || current.monotonicMs < 0) {
    throw new RangeError('单调时钟读数无效');
  }
  if (previous === null)
    return false;
  const wallDelta = epochMillis(current.wall) - epochMillis(previous.wall);
  const monotonicDelta = current.monotonicMs - previous.monotonicMs;
  if (!Number.isFinite(monotonicDelta) || monotonicDelta < 0) {
    throw new RangeError('单调时钟不可回拨；重启后必须重新采样');
  }
  return Math.abs(wallDelta - monotonicDelta) > monotonicDelta * 0.1;
}
