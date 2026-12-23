import { DEFAULT_CONFIG } from '../config.ts';
import type { Hit, HourlyReinforcement, IndexEntry, UtcInstant } from '../contracts.ts';
import { epochMillis, HOUR_MS } from './time.ts';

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
export const REINFORCING_STAGES: readonly string[] = Object.freeze(['confirmed', 'used']);

export interface AggregateHitsOptions {
  /** 计入强化的 stage 集合；省略时为 REINFORCING_STAGES（仅 confirmed / used）。 */
  readonly stages?: readonly string[];
}

export function aggregateHits(
  hits: readonly Hit[],
  hour: UtcInstant,
  cap: number = DEFAULT_CONFIG.rep_per_hour_cap,
  options: AggregateHitsOptions = {},
): ReadonlyMap<string, HourlyReinforcement> {
  if (!Number.isSafeInteger(cap) || cap < 0)
    throw new RangeError('小时强化上限无效');
  const stages = options.stages ?? REINFORCING_STAGES;
  if (!Array.isArray(stages) || stages.length === 0)
    throw new RangeError('强化阶段列表无效');
  const reinforcing = new Set<string>(stages);
  const start = epochMillis(hour);
  const groups = new Map<string, { count: number; last: Hit; strong: boolean }>();
  for (const hit of hits) {
    const time = epochMillis(hit.injectedAt);
    if (time < start || time >= start + HOUR_MS)
      continue;
    // 仅 used / confirmed 计入强化；注入（injected）只用于观测，不再自动续命。
    if (!reinforcing.has(String(hit.stage)))
      continue;
    const group = groups.get(hit.id) ?? { count: 0, last: hit, strong: false };
    group.count += 1;
    if (time > epochMillis(group.last.injectedAt))
      group.last = hit;
    group.strong ||= hit.clue === 'strong';
    groups.set(hit.id, group);
  }
  return new Map([...groups].map(([id, group]) => [id, {
    id,
    // confirmed 与 used 同属一次实际强化，按 id 共用每个条目每小时的上限。
    increment: Math.min(group.count, cap),
    lastHitAt: group.last.injectedAt,
    strong: group.strong,
  }]));
}

export function applyReinforcement(entry: IndexEntry, hit: HourlyReinforcement): IndexEntry {
  if (entry.id !== hit.id)
    throw new Error('命中 id 与条目不匹配');
  return {
    ...entry,
    rep: entry.rep + hit.increment,
    lastReinforcedAt: epochMillis(hit.lastHitAt) > epochMillis(entry.lastReinforcedAt)
      ? hit.lastHitAt : entry.lastReinforcedAt,
  };
}
