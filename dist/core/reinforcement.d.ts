import type { Hit, HourlyReinforcement, IndexEntry, UtcInstant } from '../contracts.js';
export declare function aggregateHits(hits: readonly Hit[], hour: UtcInstant, cap?: number): ReadonlyMap<string, HourlyReinforcement>;
export declare function applyReinforcement(entry: IndexEntry, hit: HourlyReinforcement): IndexEntry;
