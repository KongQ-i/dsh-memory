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
 * 单轮回收上限。
 *
 * 容量回收的量由「超限多少条」直接决定，正常情况下每轮只有个位数。但用户把
 * memory_max_entries 从 1800 改成 100 时，一次归档会一口气删掉 1700 条——
 * 配置写错的代价不该是不可逆的整库清空。按每轮 5%（至少 20 条）分批收敛，
 * 用户下个小时就能看到「库在快速变少」并改回配置。
 */
function maxTrashPerRound(config: MemoryConfig): number {
  return Math.max(20, Math.ceil(config.memory_max_entries * 0.05));
}

/**
 * 热区拥挤：hot 条数超过 index_max_rows 时，把最弱的一批降级到冷区。
 *
 * 注意移冷不减少总条数——总容量由 proposeCapacityTrash 负责。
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
  const ranked = hot
    .filter(entry => !entry.pin && elapsedHours(input.now, entry.createdAt) >= config.protect_hours)
    .map(entry => {
      const { strength } = input.decay.evaluate(entry, input.now);
      if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
        throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
      }
      return { entry, strength };
    })
    .sort((a, b) => a.strength - b.strength || epochMillis(a.entry.lastReinforcedAt) - epochMillis(b.entry.lastReinforcedAt))
    .slice(0, config.crowded_demote_rows);
  return ranked.map(({ entry }) => ({
    id: entry.id, kind: 'crowded', before: entry,
    after: { ...entry, zone: 'faded', fadeCandidateAt: null, fadedAt: input.now },
  }));
}

/**
 * 总容量超限：INDEX 条数超过 memory_max_entries 时删除最弱的一批。
 *
 * 这是唯一能真正压住总条数的通道：移冷只是换个区，条目还在。
 * 删除顺序刻意保守——先冷区（已经被判定为不值得常驻），再热区；
 * 同区内按衰减强度升序，置顶与保护期内的条目一律不动。
 * 每轮删多少由调用方按超限量给，实际删除量还会被 transition-guard 的 trash 熔断再压一次。
 */
export function proposeCapacityTrash(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly decay: DecayPolicy;
  readonly config: MemoryConfig;
}): readonly StateTransition[] {
  const { config } = input;
  const overTotal = input.entries.length - config.memory_max_entries;
  if (overTotal <= 0) return [];
  const candidates = input.entries
    .filter(entry => !entry.pin && elapsedHours(input.now, entry.createdAt) >= config.protect_hours)
    // 冷区优先：zone 排序把 faded 放前面，再按强度升序。
    .map(entry => {
      const { strength } = input.decay.evaluate(entry, input.now);
      if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
        throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
      }
      return { entry, strength, zoneRank: entry.zone === 'faded' ? 0 : 1 };
    })
    .sort((a, b) => a.zoneRank - b.zoneRank
      || a.strength - b.strength
      || epochMillis(a.entry.lastReinforcedAt) - epochMillis(b.entry.lastReinforcedAt))
    .slice(0, Math.min(overTotal, maxTrashPerRound(config)));
  return candidates.map(({ entry }) => ({
    id: entry.id, kind: 'trash', before: entry, after: null,
  }));
}

/** 两路容量提案合并后统一过熔断。 */
export function proposeCapacityTransitions(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly decay: DecayPolicy;
  readonly config: MemoryConfig;
}): readonly StateTransition[] {
  return [
    ...proposeCrowdedTransitions(input),
    ...proposeCapacityTrash(input),
    ...proposeFadedTrim(input),
  ];
}

/**
 * 冷区上限：faded 条数超过 faded_max_lines 时回收最弱的一批。
 *
 * 总容量回收只在**超过** memory_max_entries 时才动手（删到上限以下等于无故丢数据），
 * 所以库正好停在上限时既进不来也删不掉——需要另一条出口。冷区本来就是
 * 「已经被判定为不值得常驻」的那批（见 proposeCapacityTrash 注释），给它一个上限
 * 等于让最老的记忆自然淘汰：库越满，冷区越先被压回去，新记忆才有位置。
 *
 * 与总容量删除同口径：置顶与保护期内的一律不动。
 */
export function proposeFadedTrim(input: {
  readonly entries: readonly IndexEntry[];
  readonly now: UtcInstant;
  readonly decay: DecayPolicy;
  readonly config: MemoryConfig;
}): readonly StateTransition[] {
  const { config } = input;
  const faded = input.entries.filter(entry => entry.zone === 'faded');
  const over = faded.length - config.faded_max_lines;
  if (over <= 0) return [];
  return faded
    .filter(entry => !entry.pin && elapsedHours(input.now, entry.createdAt) >= config.protect_hours)
    .map(entry => {
      const { strength } = input.decay.evaluate(entry, input.now);
      if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
        throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
      }
      return { entry, strength };
    })
    .sort((a, b) => a.strength - b.strength || epochMillis(a.entry.lastReinforcedAt) - epochMillis(b.entry.lastReinforcedAt))
    .slice(0, Math.min(over, maxTrashPerRound(config)))
    .map(({ entry }) => ({ id: entry.id, kind: 'trash', before: entry, after: null }));
}

/**
 * 把容量删除落到条目上。
 *
 * 容量删除**不走** transition-guard 的 trash 熔断：熔断是防「衰减策略写错导致批量误删」，
 * 而容量删除的量由超限条数直接决定（删到正好等于 memory_max_entries 为止），
 * 本身就有界；再过一次熔断会让小库（冷区少、fuse 额度不足 1 条）永远删不动，
 * 总容量上限形同虚设。降级（fade/crowded）仍然要过熔断。
 */
function applyCapacityTrash(
  entries: readonly IndexEntry[],
  now: UtcInstant,
  decay: DecayPolicy,
  config: MemoryConfig,
): { readonly entries: readonly IndexEntry[]; readonly transitions: readonly StateTransition[] } {
  const removed = new Set<string>();
  const transitions: StateTransition[] = [];
  // 顺序执行，不能并行提议：容量删除本身会把冷区削下去，若两路都按「删除前」的
  // 集合各算一遍，同一批记忆会被多删一次（删到上限以下）。
  const capacityTransitions = proposeCapacityTrash({ entries, now, decay, config });
  for (const transition of capacityTransitions) {
    removed.add(transition.id);
    transitions.push(transition);
  }
  const afterCapacity = capacityTransitions.length === 0
    ? entries
    : entries.filter(entry => !removed.has(entry.id));
  // 冷区上限在容量删除之后再判一次：只有仍然超限才继续回收。
  for (const transition of proposeFadedTrim({ entries: afterCapacity, now, decay, config })) {
    removed.add(transition.id);
    transitions.push(transition);
  }
  if (transitions.length === 0) return { entries, transitions: [] };
  return {
    entries: entries.filter(entry => !removed.has(entry.id)),
    transitions,
  };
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
  const overTotal = input.entries.length >= config.memory_max_entries;
  if (!input.clockStable || (hotRows <= config.index_max_rows && !overTotal)) {
    return {
      entries: input.entries, transitions: [], hotRows,
      admissionPaused: hotRows > config.index_max_rows || overTotal,
      warning: input.clockStable ? null : 'clock-warn',
    };
  }
  const decay = input.decay ?? createDecayPolicy(config);
  // 先降级（过熔断），再按降级后的结果做容量删除。
  const crowded = proposeCrowdedTransitions({ entries: input.entries, now: input.now, config, decay });
  const guarded = guardTransitions(input.entries, crowded, input.guard ?? createTransitionGuard(config));
  const demoted = new Map(guarded.transitions.map(transition => [transition.id, transition.after]));
  const afterDemote = input.entries.map(entry => demoted.get(entry.id) ?? entry);
  const trash = applyCapacityTrash(afterDemote, input.now, decay, config);
  const transitions = [...guarded.transitions, ...trash.transitions];
  const entries = trash.entries;
  const remainingHotRows = entries.filter(entry => entry.zone === 'hot').length;
  return {
    entries, transitions, hotRows: remainingHotRows,
    admissionPaused: remainingHotRows > config.index_max_rows || entries.length >= config.memory_max_entries,
    warning: guarded.warning,
  };
}
