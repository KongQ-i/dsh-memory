import type { UtcInstant } from '../contracts.js';
export declare const HOUR_MS = 3600000;
export declare function epochMillis(value: UtcInstant): number;
export declare function elapsedHours(now: UtcInstant, since: UtcInstant): number;
/**
 * 把任意 UTC 时刻归一到所在整点（UTC）。
 *
 * 事务 hour、cursor、命中分片小时键必须共用同一个粒度；之前写入侧直接把
 * `new Date().toISOString()` 当成 hour，导致 cursor 与分片键永远对不上。
 */
export declare function archiveHour(at: UtcInstant): UtcInstant;
export interface ClockSample {
    readonly wall: UtcInstant;
    readonly monotonicMs: number;
}
export declare function hasClockJump(previous: ClockSample | null, current: ClockSample): boolean;
