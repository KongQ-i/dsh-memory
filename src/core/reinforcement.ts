import { DEFAULT_CONFIG } from '../config.ts';
import type { Hit, HourlyReinforcement, IndexEntry, UtcInstant } from '../contracts.ts';
import { epochMillis, HOUR_MS } from './time.ts';

export function aggregateHits(
  hits: readonly Hit[],
  hour: UtcInstant,
  cap: number = DEFAULT_CONFIG.rep_per_hour_cap,
): ReadonlyMap<string, HourlyReinforcement> {
  if (!Number.isSafeInteger(cap) || cap < 0)
    throw new RangeError('小时强化上限无效');
  const start = epochMillis(hour);
  const groups = new Map<string, { injected: number; confirmed: number; last: Hit; strong: boolean }>();
  for (const hit of hits) {
    const time = epochMillis(hit.injectedAt);
    if (time < start || time >= start + HOUR_MS)
      continue;
    const group = groups.get(hit.id) ?? { injected: 0, confirmed: 0, last: hit, strong: false };
    if (hit.stage === 'injected')
      group.injected++;
    else
      group.confirmed++;
    if (time > epochMillis(group.last.injectedAt))
      group.last = hit;
    group.strong ||= hit.clue === 'strong';
    groups.set(hit.id, group);
  }
  return new Map([...groups].map(([id, group]) => [id, {
    id,
    // injected 与 confirmed 同属一次实际强化，共用每个条目每小时的上限；
    // 之前只限制 injected，confirmed 可以无上限叠加（B10）。
    increment: Math.min(group.injected + group.confirmed, cap),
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
