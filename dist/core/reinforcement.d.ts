import type { Hit, HourlyReinforcement, IndexEntry, UtcInstant } from '../contracts.js';
/**
 * 真正计入强化的回执阶段（2.6.0 起“实际用过才强化”）。
 *
 * - `confirmed`：回执/确认产生的命中（既有生命周期）；
 * - `used`：新增的“明确使用”阶段（运行时接受；contracts/format/hit-recorder 接线后
 *   会由 `memory_use` 回执写入，格式解析与写入侧需同步放行 `stage=used`）；
 * - `injected`（自动/工具注入但未确认使用）**不计入**强化、不刷新 lastReinforcedAt、
 *   不触发 strong 复活。需要旧口径做离线对照/迁移时显式传
 *   `{ stages: ['injected', 'confirmed', 'used'] }`。
 */
export declare const REINFORCING_STAGES: readonly string[];
export interface AggregateHitsOptions {
    /** 计入强化的 stage 集合；省略时为 REINFORCING_STAGES（仅 confirmed / used）。 */
    readonly stages?: readonly string[];
}
export declare function aggregateHits(hits: readonly Hit[], hour: UtcInstant, cap?: number, options?: AggregateHitsOptions): ReadonlyMap<string, HourlyReinforcement>;
export declare function applyReinforcement(entry: IndexEntry, hit: HourlyReinforcement): IndexEntry;
