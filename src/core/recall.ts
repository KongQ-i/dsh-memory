/**
 * 确定性召回入口（兼容层）。
 *
 * - 时间/标签/摘要匹配原语在叶子模块 `text-match.ts`，这里 re-export 保持旧导出不变。
 * - `recallFromIndex` / `recallWithPartitions` 统一委托方案 B 的 `rankRecallByTokens`
 *   （IDF 覆盖、短语 exact、当前/历史分级、时间因子、单点资格线都在 ranking.ts）；
 *   本文件不再保留旁路旧打分。
 * - `recallWithPartitions` 仍返回 `{ partitions, results }` 形状，但分区只作提示，
 *   不再硬截断全库结果（B3）。
 */
import { DEFAULT_CONFIG } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { Hit, IndexEntry, RecallResult, UtcInstant } from '../contracts.ts';
import { createDecayPolicy, type DecayPolicy } from './decay.ts';
import { rankRecallByTokens } from './ranking.ts';
import { matchTags, normalizeToken } from './text-match.ts';
import { tokenizeSource } from './tokenize.ts';

export {
  countSummaryWordHits,
  findTagPhraseSpans,
  matchTags,
  normalizeToken,
  parseTimeHint,
  splitSummaryWords,
  type TimeHint,
  type TimeWindowRange,
} from './text-match.ts';

export interface RecallQuery {
  readonly tokens: readonly string[];
  /** 原始查询文本（应只含当前用户消息）；用于时间提示独立词/引号判定与多词标签短语。 */
  readonly text?: string;
}

/**
 * 按查询命中的标签分组：命中标签即分区，只作提示/日志用途。
 * 匹配口径与 `matchTags` 一致：exact 或 prefix（标签以查询词开头）；不再接受
 * “查询词以标签开头”这类与打分不一致的双向前缀。
 */
export function partitionByTags(entries: readonly IndexEntry[], tokens: readonly string[], minSize: number = 3): { tags: string[]; entries: IndexEntry[] } | null {
  const needles = tokens.map(normalizeToken).filter(token => token !== '');
  if (needles.length === 0)
    return null;
  const hit = new Set<string>();
  for (const entry of entries) {
    for (const tag of entry.tags ?? []) {
      if (hit.has(tag))
        continue;
      if (matchTags([tag], needles) !== null)
        hit.add(tag);
    }
  }
  if (hit.size === 0)
    return null;
  const pool = entries.filter(entry => (entry.tags ?? []).some(tag => hit.has(tag)));
  if (pool.length < minSize)
    return null;
  return { tags: [...hit], entries: pool };
}

export function recallFromIndex(
  entries: readonly IndexEntry[],
  query: RecallQuery,
  now: UtcInstant,
  decay: DecayPolicy = createDecayPolicy(),
  config: MemoryConfig = DEFAULT_CONFIG,
): readonly RecallResult[] {
  // tokenize() 产出的 tokens 自带原文：旧调用方（只传 tokens）也按原文解析时间/短语，
  // 避免 ranking 内部过滤 tokens 生成新数组后丢失 WeakMap 原文。
  const text = query.text ?? tokenizeSource(query.tokens);
  if (text === undefined)
    return [...rankRecallByTokens(entries, query.tokens, now, decay, config)];
  return [...rankRecallByTokens(entries, query.tokens, now, decay, config, { text })];
}

/**
 * 全库召回 + 分区标签提示。`results` 始终来自全库排序（不会因某个分区 pool 存在
 * 就丢弃 pool 外候选）；`partitions` 只是 `partitionByTags` 命中的标签列表或 null。
 */
export function recallWithPartitions(
  entries: readonly IndexEntry[],
  query: RecallQuery,
  now: UtcInstant,
  decay: DecayPolicy = createDecayPolicy(),
  config: MemoryConfig = DEFAULT_CONFIG,
  options: { minPartition?: number } = {},
): { partitions: string[] | null; results: readonly RecallResult[] } {
  const partition = partitionByTags(entries, query.tokens, options.minPartition ?? 3);
  return {
    partitions: partition === null ? null : partition.tags,
    results: recallFromIndex(entries, query, now, decay, config),
  };
}

/** 衰减强度落到表达档；`0 < R < 0.1` 是独立的一档，不能当成"已经忘了"。 */
export type StrengthBand = 'clear' | 'recalled' | 'faded' | 'trace' | 'gone';

export function strengthBand(strength: number): StrengthBand {
  if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new RangeError('强度必须在 [0, 1] 内');
  }
  if (strength >= 0.8)
    return 'clear';
  if (strength >= 0.5)
    return 'recalled';
  if (strength >= 0.1)
    return 'faded';
  if (strength > 0)
    return 'trace';
  return 'gone';
}

/** 召回结果转命中记录；没有标签命中即摘要命中，不伪装成 exact。 */
export function hitFromRecall(
  result: RecallResult,
  session: string,
  injectedAt: UtcInstant,
  clue: Hit['clue'] = 'normal',
): Hit {
  const match = result.match ?? 'summary';
  return { session, id: result.id, injectedAt, match, score: result.score, clue, stage: 'injected' };
}
