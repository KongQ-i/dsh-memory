import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { HourlyReinforcement, IndexEntry, StateTransition, UtcInstant } from '../contracts.ts';
import { maxTrashPerRound, proposeCapacityTrash, proposeCrowdedTransitions, proposeFadedTrim } from './capacity.ts';
import { createDecayPolicy, type DecayPolicy } from './decay.ts';
import { applyReinforcement } from './reinforcement.ts';
import { nextTransition } from './state-machine.ts';
import { epochMillis } from './time.ts';
import { createTransitionGuard, guardTransitions, type TransitionGuard } from './transition-guard.ts';

/** 条目离开活跃库进入回收站的原因。 */
export type TrashReason = 'natural' | 'capacity' | 'faded-trim' | 'reclaim' | 'consolidated';

export interface TrashDisposition {
  readonly reason: TrashReason;
  /** 细分原因：over-total / full-buffer / over-faded-limit。 */
  readonly detail?: string;
}

export interface HourPlan {
  readonly entries: readonly IndexEntry[];
  readonly transitions: readonly StateTransition[];
  readonly unknownHitIds: readonly string[];
  readonly warning: string | null;
  readonly hotRows: number;
  readonly admissionPaused: boolean;
  /** 被移入回收站的条目 id → 原因（供归档层写入回收站与审计）。 */
  readonly trashReasons: ReadonlyMap<string, TrashDisposition>;
}

function applyTransitions(entries: readonly IndexEntry[], transitions: readonly StateTransition[]): IndexEntry[] {
  const changes = new Map(transitions.map(transition => [transition.id, transition]));
  return entries.flatMap(entry => {
    const change = changes.get(entry.id);
    return change ? (change.after === null ? [] : [change.after]) : [entry];
  });
}

export function planHour(input: {
  readonly entries: readonly IndexEntry[];
  readonly hits: ReadonlyMap<string, HourlyReinforcement>;
  readonly now: UtcInstant;
  readonly clockStable: boolean;
  readonly decay?: DecayPolicy;
  readonly guard?: TransitionGuard;
  readonly config?: MemoryConfig;
}): HourPlan {
  epochMillis(input.now);
  const ids = new Set(input.entries.map(entry => entry.id));
  if (ids.size !== input.entries.length)
    throw new Error('INDEX 含重复 id');
  const config = resolveConfig(input.config);
  const unknownHitIds = [...input.hits.keys()].filter(id => !ids.has(id));
  if (!input.clockStable) {
    const hotRows = input.entries.filter(entry => entry.zone === 'hot').length;
    return {
      entries: input.entries, transitions: [], unknownHitIds,
      warning: 'clock-warn', hotRows,
      admissionPaused: hotRows > config.index_max_rows || input.entries.length >= config.memory_max_entries,
      trashReasons: new Map(),
    };
  }
  const decay = input.decay ?? createDecayPolicy(config);
  const guard = input.guard ?? createTransitionGuard(config);
  const reinforced = input.entries.map(entry => {
    const hit = input.hits.get(entry.id);
    return hit ? applyReinforcement(entry, hit) : entry;
  });
  const proposed: StateTransition[] = [];
  for (const entry of reinforced) {
    const age = decay.evaluate(entry, input.now);
    if (!Number.isFinite(age.strength) || age.strength < 0 || age.strength > 1) {
      throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
    }
    const transition = nextTransition(entry, {
      now: input.now,
      effectiveAgeHours: age.effectiveAgeHours,
      hit: input.hits.has(entry.id),
      strongHit: input.hits.get(entry.id)?.strong ?? false,
      clockStable: true,
    }, config);
    if (transition)
      proposed.push(transition);
  }
  // 自然删除配额有限：候选按稳定顺序排队（最久未强化在前，id 兜底），
  // 超过额度的部分顺延下轮；同一轮里不再让容量/冷区通道把它们重复删一遍。
  const naturalTrash = proposed
    .filter(transition => transition.kind === 'trash')
    .sort((a, b) => epochMillis(a.before.lastReinforcedAt) - epochMillis(b.before.lastReinforcedAt)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const naturalTrashIds = new Set(naturalTrash.map(transition => transition.id));
  const nonTrash = proposed.filter(transition => transition.kind !== 'trash');
  proposed.splice(0, proposed.length, ...nonTrash, ...naturalTrash);
  // 衰减流转与热区降级都要过熔断（限额内分批）；容量删除单独算（有界，不过自然熔断）。
  proposed.push(...proposeCrowdedTransitions({
    entries: applyTransitions(reinforced, proposed), now: input.now, decay, config,
  }));
  const guarded = guardTransitions(reinforced, proposed, guard);
  const transitions = guarded.transitions;
  const warning = guarded.warning;
  const trashReasons = new Map<string, TrashDisposition>();
  const acceptedNaturalTrash = new Set<string>();
  for (const transition of transitions) {
    if (transition.kind !== 'trash')
      continue;
    acceptedNaturalTrash.add(transition.id);
    trashReasons.set(transition.id, { reason: 'natural' });
  }
  const deferredNaturalTrash = new Set([...naturalTrashIds].filter(id => !acceptedNaturalTrash.has(id)));
  const afterDecay = applyTransitions(reinforced, transitions);
  // 容量回收与冷区回收共享一个单轮预算，合计不得超过 max(20, ceil(5%×容量))。
  const roundBudget = maxTrashPerRound(config);
  const capacityTrash = proposeCapacityTrash({
    entries: afterDecay, now: input.now, decay, config, budget: roundBudget,
    excludeIds: deferredNaturalTrash,
  });
  for (const transition of capacityTrash)
    trashReasons.set(transition.id, { reason: 'capacity', detail: 'over-total' });
  const capacityTrashed = new Set(capacityTrash.map(transition => transition.id));
  // 同一条目一轮只能有一种最终流转：容量回收优先，之前对它的移冷/复活/降级等流转被删除取代。
  const keptTransitions = transitions.filter(transition => !capacityTrashed.has(transition.id));
  const alreadyTransformed = new Set(keptTransitions.map(transition => transition.id));
  const afterCapacity = afterDecay.filter(entry => !capacityTrashed.has(entry.id));
  // 冷区上限/满库缓冲也在这里落地；本轮已有流转或已排入自然删除顺延的条目不再被冷区回收重复处理。
  const excludeFromTrim = new Set<string>([...alreadyTransformed, ...deferredNaturalTrash]);
  const atFullBuffer = afterCapacity.length >= config.memory_max_entries;
  const fadedTrim = proposeFadedTrim({
    entries: afterCapacity,
    now: input.now, decay, config,
    budget: Math.max(0, roundBudget - capacityTrash.length),
    excludeIds: excludeFromTrim,
  });
  for (const transition of fadedTrim) {
    trashReasons.set(transition.id, {
      reason: 'faded-trim',
      detail: atFullBuffer ? 'full-buffer' : 'over-faded-limit',
    });
  }
  const allTrashed = [...capacityTrash, ...fadedTrim];
  const trashed = new Set(allTrashed.map(transition => transition.id));
  const entries = trashed.size === 0 ? afterDecay : afterDecay.filter(entry => !trashed.has(entry.id));
  const allTransitions = [...keptTransitions, ...allTrashed];
  const hotRows = entries.filter(entry => entry.zone === 'hot').length;
  return {
    entries, transitions: allTransitions, unknownHitIds, warning,
    hotRows,
    admissionPaused: hotRows > config.index_max_rows || entries.length >= config.memory_max_entries,
    trashReasons,
  };
}
