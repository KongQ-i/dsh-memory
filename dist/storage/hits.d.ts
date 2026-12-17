import type { Hit, UtcInstant } from '../contracts.js';
export declare const HIT_QUARANTINE_DIR = "hits/quarantine";
/** 已提交归档但分片可能尚未移走的消费账本；防止崩在提交与搬移之间时重复强化。 */
export declare const HIT_DRAINED_LEDGER = "hits/.drained.json";
export declare function hitHourKey(at: UtcInstant): string;
export declare function hitShardRelative(session: string, hourKey: string): string;
export declare function consumedShardRelative(session: string, hourKey: string): string;
export declare function appendHitLine(root: string, hit: Hit): Promise<string>;
export declare function readHitShard(root: string, session: string, hourKey: string): Promise<readonly Hit[]>;
/** 已追加但未消费的分片小时键，升序。 */
export declare function listHitShards(root: string, session: string): Promise<readonly string[]>;
/** 把分片移入 `hits/consumed/`，返回其中命中条数；分片不存在视为已消费。 */
export declare function consumeHitShard(root: string, session: string, hourKey: string): Promise<number>;
export interface QuarantineResult {
    readonly relative: string;
    readonly absolute: string;
}
/**
 * 把解析失败的命中分片整份移入隔离区并写一份不含原文的说明。
 * 隔离动作本身必须成功：先原子 rename 走坏分片，再写 reason 侧车；
 * 任一步失败都抛错，让调用方如实记录「隔离失败、稍后重试」而不是假装已处理。
 */
export declare function quarantineHitShard(root: string, session: string, hourKey: string, at: UtcInstant, reason: string): Promise<QuarantineResult>;
export declare function drainedKey(session: string, hourKey: string): string;
export interface DrainedLedger {
    readonly keys: ReadonlySet<string>;
    readonly raw: string | null;
}
/** 读取消费账本；缺失或损坏时按空账本处理（最坏只会多隔离/重复不可避，且不复用坏数据）。 */
export declare function readDrainedLedger(root: string): Promise<DrainedLedger>;
export declare function renderDrainedLedger(keys: ReadonlySet<string>): string;
/**
 * 补齐「已提交归档但命中分片还没搬走」的残留（M5b）：
 * 消费账本里记着的分片只做幂等搬移，搬移成功或分片已不存在就从账本移除；
 * 搬移失败（I/O）保留账目，下次恢复/归档再试，绝不重复强化。
 */
export declare function settleDrainedShards(root: string): Promise<string[]>;
