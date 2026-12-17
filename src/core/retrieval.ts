import { DEFAULT_CONFIG } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { RecallEvidence, RecallResult } from '../contracts.ts';
import { similarityTokens } from './consolidate.ts';

export interface ScoredEvidence {
  readonly raw: number;
  readonly score: number;
  readonly eligible: boolean;
}

export interface DiversifyOptions {
  /** 0 = 纯相关度，1 = 纯多样性；默认 0.35。 */
  readonly lambda?: number;
  /** 最多返回前 N 条（默认返回完整顺序）；供只需前缀的调用方提前停止。 */
  readonly limit?: number;
  /**
   * 相似度加权方式（默认 'uniform' = 旧版等权 Dice，行为逐位不变）：
   * - 'uniform'：每个 token 权重 1。
   * - 'idf'：按候选池文档频率给相似度 token 降权（BM25 风格平滑 IDF）。
   *   「记忆」「插件」这类几乎所有候选都带的通用标签权重趋近 0，不再让高相关条目
   *   因为共享通用标签被互相推开、而低相似度的弱相关条目反而上浮。
   */
  readonly weighting?: 'uniform' | 'idf';
}

/**
 * 注入前的多样性重排（MMR：Maximal Marginal Relevance）。
 *
 * 为什么需要：注入位只有 inject_max_rows 条，纯相关度排序会让置顶和高 rep 的少数
 * 条目长期霸榜——实测库里 12 条置顶 + 30 条高 rep 足以占满头部，语义不同但同样
 * 相关的记忆挤不进来。mcp-memory-service 的做法是「多取 3 倍再用合成分重排」，
 * Zep 用 RRF/MMR 重排，这里只保留最省的那一半：贪心选「相关度 − λ×已选最大相似度」。
 *
 * 相似度与 consolidate 同口径（中文二元组 + 英文词），因此「同一件事的两条记忆」
 * 在重排和去重两处都会互相靠近，不会出现两种不一致的相似度。
 */
const DEFAULT_LAMBDA = 0.35;

/** 参与相似度计算的条目字段（INDEX 条目与召回结果都满足这个形状）。 */
interface EntryText {
  readonly topic: string;
  readonly summary: string;
  readonly tags?: readonly string[];
}

/** 已排序候选：召回结果、原顺序下标、预计算的相似度词集。 */
interface RankedResult {
  readonly item: RecallResult;
  readonly index: number;
  readonly tokens: ReadonlySet<string>;
  readonly base: number;
  /** 仅 'idf' 加权模式：token → 权重（候选池内 IDF）与权重和；uniform 模式为 undefined / 0。 */
  readonly weights: ReadonlyMap<string, number> | undefined;
  readonly weightSum: number;
  /** 相对已选集合的最大相似度；每选入一条只增量更新一次。 */
  maxSim: number;
}

function dice(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0)
    return 0;
  let hit = 0;
  for (const token of left)
    if (right.has(token))
      hit += 1;
  return (2 * hit) / (left.size + right.size);
}

/** IDF 加权 Dice：公共 token 按候选池 IDF 计权，通用词不再主导相似度。 */
function weightedDice(left: RankedResult, right: RankedResult): number {
  if (left.weightSum === 0 || right.weightSum === 0 || left.weights === undefined || right.weights === undefined)
    return 0;
  let shared = 0;
  for (const [token, weight] of left.weights) {
    if (right.tokens.has(token))
      shared += weight;
  }
  return shared === 0 ? 0 : (2 * shared) / (left.weightSum + right.weightSum);
}

function entryTokens(entry: EntryText): Set<string> {
  const set = new Set<string>();
  for (const token of similarityTokens(entry.topic))
    set.add(token);
  for (const token of similarityTokens(entry.summary))
    set.add(token);
  for (const tag of entry.tags ?? []) {
    const normalized = String(tag).trim().toLowerCase();
    if (normalized !== '')
      set.add(normalized);
  }
  return set;
}

/**
 * 贪心 MMR 重排（惰性迭代器）。
 *
 * 每个候选维护「与已选集合的最大相似度」：选入一条时只对剩余候选各算一次
 * dice 并取 max，把原来每轮重算所有已选对的 O(n³) 降到 O(n²)。
 * 候选扫描顺序、严格 `>` 比较与逐对增量更新都和逐轮重算完全一致，
 * 因此贪心顺序、同分 tie-break 以及浮点结果都与旧实现相同。
 *
 * 每次 `next()` 才算出下一条，调用方拿到足够前缀后即可停止，
 * 剩余候选的相似度更新也不会再做。
 *
 * @param results 已按 score 降序（或任意顺序）的召回结果
 * @param options.lambda 0 = 纯相关度（等价于原行为），1 = 纯多样性；默认 0.35
 * @param options.limit 最多产出前 N 条；省略或非有限正数返回完整顺序，<= 0 返回空前缀
 */
export function* iterateDiversifyRecall(
  results: readonly RecallResult[],
  options: DiversifyOptions = {},
): Generator<RecallResult, void, undefined> {
  const list = [...results];
  const limit = normalizeLimit(options.limit, list.length);
  if (list.length === 0 || limit === 0)
    return;
  if (list.length === 1) {
    yield list[0]!;
    return;
  }
  const lambda = Math.min(1, Math.max(0, options.lambda ?? DEFAULT_LAMBDA));
  const weighting = options.weighting === 'idf' ? 'idf' : 'uniform';
  const peak = Math.max(...list.map(item => item.score));
  const sorted = list
    .map((item, index) => ({ item, index, tokens: entryTokens(item) }))
    .sort((left, right) => right.item.score - left.item.score || left.index - right.index);
  // 候选池内文档频率：只在需要加权相似度时计算，uniform 路径保持旧实现不做任何额外探测。
  const idfWeights = new Map<string, number>();
  if (weighting === 'idf') {
    const total = sorted.length;
    const df = new Map<string, number>();
    for (const candidate of sorted) {
      for (const token of candidate.tokens)
        df.set(token, (df.get(token) ?? 0) + 1);
    }
    for (const [token, count] of df)
      idfWeights.set(token, Math.log(1 + (total - count + 0.5) / (count + 0.5)));
  }
  const pool: RankedResult[] = sorted.map((candidate) => {
    const relevance = peak > 0 ? candidate.item.score / peak : 0;
    if (weighting === 'uniform')
      return { ...candidate, weights: undefined, weightSum: 0, base: (1 - lambda) * relevance, maxSim: 0 };
    const weights = new Map<string, number>();
    let weightSum = 0;
    for (const token of candidate.tokens) {
      const weight = idfWeights.get(token) ?? 0;
      weights.set(token, weight);
      weightSum += weight;
    }
    return { ...candidate, weights, weightSum, base: (1 - lambda) * relevance, maxSim: 0 };
  });
  let yielded = 0;
  while (pool.length > 0 && yielded < limit) {
    let bestIndex = 0;
    let bestValue = -Infinity;
    for (let index = 0; index < pool.length; index += 1) {
      const candidate = pool[index]!;
      const value = candidate.base - lambda * candidate.maxSim;
      if (value > bestValue) {
        bestValue = value;
        bestIndex = index;
      }
    }
    const [chosen] = pool.splice(bestIndex, 1);
    yielded += 1;
    yield chosen!.item;
    if (yielded >= limit)
      return;
    // 新选入的这条只影响剩余候选的最大相似度：取一次 max 即可。
    // 对每个剩余候选按选入顺序增量更新，与旧实现内层循环的 max 迭代顺序一致。
    for (const candidate of pool) {
      const sim = weighting === 'idf'
        ? weightedDice(candidate, chosen!)
        : dice(candidate.tokens, chosen!.tokens);
      if (sim > candidate.maxSim)
        candidate.maxSim = sim;
    }
  }
}

function normalizeLimit(limit: number | undefined, total: number): number {
  if (limit === undefined)
    return total;
  if (!(limit > 0))
    return 0;
  if (!Number.isFinite(limit))
    return total;
  return Math.min(total, Math.floor(limit));
}

/**
 * 贪心 MMR 重排。默认返回完整顺序（不做截断），由调用方按行数 / token 预算取前 N 条；
 * 只需要前缀时传 `limit`，或直接用 `iterateDiversifyRecall` 按需拉取。
 */
export function diversifyRecall(results: readonly RecallResult[], options: DiversifyOptions = {}): RecallResult[] {
  return Array.from(iterateDiversifyRecall(results, options));
}

export function scoreRecall(evidence: RecallEvidence, strength: number, config: MemoryConfig = DEFAULT_CONFIG): ScoredEvidence {
  if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new RangeError('强度 R 必须在 [0, 1] 内');
  }
  if (!Number.isSafeInteger(evidence.summaryWordHits) || evidence.summaryWordHits < 0) {
    throw new RangeError('摘要命中词数必须是非负整数');
  }
  const weights = { exact: config.tag_exact, prefix: config.tag_prefix, assoc: config.tag_assoc };
  // `summary` 是"仅摘要命中"的标记，不带标签权重；摘要分由下面的门槛决定。
  const tagWeight = evidence.match === null || evidence.match === 'summary' ? 0 : weights[evidence.match];
  const summaryPart = strength >= config.summary_gate_strength
    ? Math.min(config.summary_per_word * evidence.summaryWordHits, config.summary_cap)
    : 0;
  const raw = tagWeight + summaryPart;
  const weighted = raw * (0.4 + strength);
  const score = evidence.match === 'exact' ? Math.max(weighted, config.exact_floor) : weighted;
  return { raw, score, eligible: score >= config.recall_threshold };
}
