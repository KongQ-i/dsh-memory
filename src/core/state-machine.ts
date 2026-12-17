import { DEFAULT_CONFIG } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry, StateTransition, TransitionKind, UtcInstant } from '../contracts.ts';
import { elapsedHours, epochMillis } from './time.ts';

export interface TransitionContext {
  readonly now: UtcInstant;
  readonly effectiveAgeHours: number;
  readonly hit: boolean;
  readonly strongHit: boolean;
  readonly clockStable: boolean;
}

export function nextTransition(
  entry: IndexEntry,
  context: TransitionContext,
  config: MemoryConfig = DEFAULT_CONFIG,
): StateTransition | null {
  epochMillis(context.now);
  if (!context.clockStable)
    return null;
  if (!Number.isFinite(context.effectiveAgeHours) || context.effectiveAgeHours < 0) {
    throw new RangeError('策略计算出的有效年龄 A 必须为有限非负数');
  }
  if (context.strongHit && !context.hit)
    throw new Error('strongHit 必须对应实际命中');
  const change = (kind: TransitionKind, after: IndexEntry | null): StateTransition => ({
    id: entry.id, kind, before: entry, after,
  });
  if (entry.pin) {
    return entry.zone === 'hot' && entry.fadeCandidateAt === null && entry.fadedAt === null
      ? null
      : change('pin', { ...entry, zone: 'hot', fadeCandidateAt: null, fadedAt: null });
  }
  if (entry.zone === 'faded' && context.strongHit) {
    return change('revive', { ...entry, zone: 'hot', fadeCandidateAt: null, fadedAt: null });
  }
  if (entry.fadeCandidateAt !== null && (context.hit || context.effectiveAgeHours < config.fade_at_hours)) {
    return change('clear-candidate', { ...entry, fadeCandidateAt: null });
  }
  if (elapsedHours(context.now, entry.createdAt) < config.protect_hours)
    return null;
  if (entry.zone === 'hot') {
    if (context.hit || context.effectiveAgeHours < config.fade_at_hours)
      return null;
    if (entry.fadeCandidateAt === null) {
      return change('candidate', { ...entry, fadeCandidateAt: context.now });
    }
    if (elapsedHours(context.now, entry.fadeCandidateAt) < 1)
      return null;
    return change('fade', { ...entry, zone: 'faded', fadeCandidateAt: null, fadedAt: context.now });
  }
  if (entry.fadedAt === null)
    throw new Error('冷区条目缺少 faded_at');
  if (elapsedHours(context.now, entry.fadedAt) < config.fade_min_observe_hours)
    return null;
  return context.effectiveAgeHours >= config.delete_at_hours ? change('trash', null) : null;
}
