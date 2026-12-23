import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry, StateTransition, UtcInstant } from '../contracts.ts';
import { createDecayPolicy } from './decay.ts';
import type { DecayPolicy } from './decay.ts';
import { elapsedHours, epochMillis } from './time.ts';
import { createTransitionGuard, guardTransitions } from './transition-guard.ts';
import type { TransitionGuard } from './transition-guard.ts';

export interface CapacityPlan {
  readonly entries: readonly IndexEntry[];
  readonly transitions: readonly StateTransition[];
  readonly hotRows: number;
  readonly admissionPaused: boolean;
  readonly warning: string | null;
}

/**
 * 容量/冷区回收共享的单轮删除预算：`max(20, ceil(5% × memory_max_entries))`。
 *
 * 总量回收与冷区回收（含满库缓冲）合计不得超过这个数，避免同一轮被两条通道各删一遍。
 */
export function maxTrashPerRound(config: MemoryConfig): number {
  return Math.max(20, Math.ceil(config.memory_max_entries * 0.05));
}

interface RankedEntry {
  readonly entry: IndexEntry;
  readonly strength: number;
  readonly zoneRank: number;
}

/** 候选排序：冷区优先 → 强度升序（最弱先走）→ 最久未强化 → id 兜底，保证分批稳定可复现。 */
function rankEligible(
  entries: readonly IndexEntry[],
  now: UtcInstant,
  decay: DecayPolicy,
  config: MemoryConfig,
  zones: 'all' | 'faded',
  excludeIds?: ReadonlySet<string>,
): RankedEntry[] {
  const ranked: RankedEntry[] = [];
  for (const entry of entries) {
    if (entry.pin)
      continue;
    if (zones === 'faded' && entry.zone !== 'faded')
      continue;
    if (excludeIds?.has(entry.id) === true)
      continue;
    if (elapsedHours(now, entry.createdAt) < config.protect_hours)
      continue;
    const { strength } = decay.evaluate(entry, now);
    if (!Number.isFinite(strength) || strength < 0 || strength > 1)
      throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
    ranked.push({ entry, strength, zoneRank: entry.zone === 'faded' ? 0 : 1 });
  }
  ranked.sort((a, b) => a.zoneRank - b.zoneRank
    || a.strength - b.strength
    || epochMillis(a.entry.lastReinforcedAt) - epochMillis(b.entry.lastReinforcedAt)
    || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0));
  return ranked;
}

function toTrashTransitions(picks: readonly RankedEntry[]): StateTransition[] {
  return picks.map(({ entry }) => ({ id: entry.id, kind: 'trash', before: entry, after: null }));
}

/**
 * 热区拥挤：hot 条数超过 index_max_rows 时，把最弱的一批降级到冷区。
 *
 * 注意移冷不减少总条数——总容量由 proposeCapacityTrash / proposeFadedTrim 负责。
 * 单条本轮移冷/降级总数还会被 transition-guard 的 fade 熔断按额度分批执行。
 */
export function proposeCrowdedTransitions(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly decay: DecayPolicy;
  readonly config: MemoryConfig;
}): readonly StateTransition[] {
  const { config } = input;
  const hot = input.entries.filter(entry => entry.zone === 'hot');
  if (hot.length <= config.index_max_rows) return [];
  const ranked = rankEligible(input.entries, input.now, input.decay, input.config, 'all')
    .filter(item => item.entry.zone === 'hot')
    .slice(0, config.crowded_demote_rows);
  return ranked.map(({ entry }) => ({
    id: entry.id, kind: 'crowded', before: entry,
    after: { ...entry, zone: 'faded', fadeCandidateAt: null, fadedAt: input.now },
  }));
}

/**
 * 总容量超限：INDEX 条数超过 memory_max_entries 时回收最弱的一批。
 *
 * 删除顺序刻意保守——先冷区（已经被判定为不值得常驻），再热区；同区内按衰减强度升序，
 * 置顶与保护期内的条目一律不动。实际删除量受 `budget`（与冷区回收共享的单轮预算）约束；
 * 容量回收不经过 transition-guard 的自然删除熔断。
 */
export function proposeCapacityTrash(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly decay: DecayPolicy;
  readonly config: MemoryConfig;
  readonly budget?: number;
  /** 已排入自然删除顺延队列的条目：交给自然熔断分批处理，容量通道本轮不重复回收。 */
  readonly excludeIds?: ReadonlySet<string>;
}): readonly StateTransition[] {
  const { config } = input;
  const overTotal = input.entries.length - config.memory_max_entries;
  if (overTotal <= 0) return [];
  const limit = Math.max(0, Math.floor(input.budget ?? maxTrashPerRound(config)));
  if (limit === 0) return [];
  const picks = rankEligible(input.entries, input.now, input.decay, input.config, 'all', input.excludeIds)
    .slice(0, Math.min(overTotal, limit));
  return toTrashTransitions(picks);
}

/**
 * 冷区回收：faded 条数超过 faded_max_lines，或库恰好顶到总容量上限时回收最弱的冷条目。
 *
 * - 冷区超上限：删到 faded_max_lines 为止。
 * - 满库临界（entries.length >= memory_max_entries）：按容量约 5% 腾出可写缓冲
 *   `max(1, ceil(5% × memory_max_entries))` 条（受单轮预算限制），让 admissionPaused=false。
 *   只动未置顶、过保护期的冷区条目；全置顶/全保护期时一条不删，如实保持暂停。
 *
 * 置顶与保护期内一律不动；与总容量回收共享调用方传入的 `budget`（剩余额度）。
 */
export function proposeFadedTrim(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly decay: DecayPolicy;
  readonly config: MemoryConfig;
  readonly budget?: number;
  /** 本轮已有其它流转（或已排入自然删除顺延）的条目不再被冷区回收重复处理。 */
  readonly excludeIds?: ReadonlySet<string>;
}): readonly StateTransition[] {
  const { config } = input;
  const limit = Math.max(0, Math.floor(input.budget ?? maxTrashPerRound(config)));
  if (limit === 0) return [];
  const fadedCount = input.entries.filter(entry => entry.zone === 'faded').length;
  const over = fadedCount - config.faded_max_lines;
  let need = Math.max(0, over);
  if (input.entries.length >= config.memory_max_entries) {
    const buffer = Math.max(1, Math.min(
      maxTrashPerRound(config),
      Math.ceil(config.memory_max_entries * 0.05),
    ));
    need = Math.max(need, input.entries.length - config.memory_max_entries + buffer);
  }
  if (need <= 0) return [];
  const picks = rankEligible(input.entries, input.now, input.decay, input.config, 'faded', input.excludeIds)
    .slice(0, Math.min(need, limit));
  return toTrashTransitions(picks);
}

/** 容量三路提案（拥挤降级 → 总量回收 → 冷区/满库回收）顺序执行并共享单轮删除预算。 */
export function proposeCapacityTransitions(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly decay: DecayPolicy;
  readonly config: MemoryConfig;
}): readonly StateTransition[] {
  const budget = maxTrashPerRound(input.config);
  const crowded = proposeCrowdedTransitions(input);
  const demoted = new Map(crowded.map(change => [change.id, change.after]));
  const afterDemote = crowded.length === 0
    ? input.entries
    : input.entries.map(entry => demoted.get(entry.id) ?? entry);
  const capacityTrash = proposeCapacityTrash({
    entries: afterDemote, now: input.now, decay: input.decay, config: input.config, budget,
  });
  const removed = new Set(capacityTrash.map(change => change.id));
  const afterCapacity = capacityTrash.length === 0
    ? afterDemote
    : afterDemote.filter(entry => !removed.has(entry.id));
  const fadedTrim = proposeFadedTrim({
    entries: afterCapacity, now: input.now, decay: input.decay, config: input.config,
    budget: Math.max(0, budget - capacityTrash.length),
  });
  return [...crowded, ...capacityTrash, ...fadedTrim];
}

export function planCapacity(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly clockStable: boolean;
  readonly decay?: DecayPolicy;
  readonly guard?: TransitionGuard;
  readonly config?: MemoryConfig;
}): CapacityPlan {
  epochMillis(input.now);
  const ids = new Set(input.entries.map(entry => entry.id));
  if (ids.size !== input.entries.length) throw new Error('INDEX 含重复 id');
  const config = resolveConfig(input.config);
  const hotRows = input.entries.filter(entry => entry.zone === 'hot').length;
  const atOrOverTotal = input.entries.length >= config.memory_max_entries;
  if (!input.clockStable || (hotRows <= config.index_max_rows && !atOrOverTotal)) {
    return {
      entries: input.entries, transitions: [], hotRows,
      admissionPaused: hotRows > config.index_max_rows || atOrOverTotal,
      warning: input.clockStable ? null : 'clock-warn',
    };
  }
  const decay = input.decay ?? createDecayPolicy(config);
  // 先降级（过移冷熔断），再按降级后的结果做容量回收（共享单轮预算）。
  const crowded = proposeCrowdedTransitions({ entries: input.entries, now: input.now, config, decay });
  const guarded = guardTransitions(input.entries, crowded, input.guard ?? createTransitionGuard(config));
  const demoted = new Map(guarded.transitions.map(transition => [transition.id, transition.after]));
  const afterDemote = input.entries.map(entry => demoted.get(entry.id) ?? entry);
  const budget = maxTrashPerRound(config);
  const capacityTrash = proposeCapacityTrash({
    entries: afterDemote, now: input.now, decay, config, budget,
  });
  const removed = new Set(capacityTrash.map(transition => transition.id));
  const afterCapacity = capacityTrash.length === 0
    ? afterDemote
    : afterDemote.filter(entry => !removed.has(entry.id));
  const fadedTrim = proposeFadedTrim({
    entries: afterCapacity, now: input.now, decay, config,
    budget: Math.max(0, budget - capacityTrash.length),
  });
  const allRemoved = new Set([...removed, ...fadedTrim.map(transition => transition.id)]);
  const entries = afterDemote.filter(entry => !allRemoved.has(entry.id));
  const transitions = [...guarded.transitions, ...capacityTrash, ...fadedTrim];
  const remainingHotRows = entries.filter(entry => entry.zone === 'hot').length;
  return {
    entries, transitions, hotRows: remainingHotRows,
    admissionPaused: remainingHotRows > config.index_max_rows || entries.length >= config.memory_max_entries,
    warning: guarded.warning,
  };
}
