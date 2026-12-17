/**
 * 记忆去重整合：找出「说的是同一件事」的条目，合并成一条。
 *
 * 纯函数，不做 I/O，不生成任何新文本——合并只做取舍（保留哪条的正文、合并标签），
 * 因为确定性核心不能编造内容。真正写盘在 `storage/consolidate-run.js`。
 *
 * 相似度用 IDF 加权余弦：中文按二元组切，英文按 3 字母以上的词切。
 * 纯 bigram 会在「记忆插件」和「记忆范围」这类词上互通太宽，IDF 能压下去。
 */
import type { IndexEntry } from '../contracts.ts';

export type TokenSet = ReadonlySet<string>;

/** 中文二元组 + 英文单词。与面板星图连线的分词口径保持一致。 */
export function similarityTokens(value: unknown): Set<string> {
  const set = new Set<string>();
  const text = String(value ?? '').toLowerCase();
  if (text === '') return set;
  const cjk = text.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 1 < cjk.length; i += 1) set.add(cjk.slice(i, i + 2));
  // 英文/数字：先把中文字符换成空格，剩下的按非字母数字切词。
  // 之前这里写成了 `[^\u4e00-\u9fff]`（非中文换成空格），把英文本身全替换掉了，
  // 于是 "dsh-memory" 一个词都提不出来。
  text.replace(/[\u4e00-\u9fff]/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter(word => word.length >= 3)
    .forEach(word => set.add(word));
  return set;
}

/**
 * 相似度：主题 Dice 为主、摘要 Dice 为辅。
 *
 * 为什么不用 IDF 加权余弦：实测在真实库（188 条）上，余弦把「记忆范围 / 记忆范围约定」
 * 这种明显重复只算到 0.18——两条短主题的向量都很短，共有的词被各自的长摘要稀释了。
 * Dice 直接看集合重叠比例，短主题几乎完全重合时就是高分，才符合「同一件事」的直觉。
 * 主题权重更高是因为主题就是这条记忆的名字：名字几乎一样，基本就是同一件事。
 */
const TOPIC_WEIGHT = 0.72;
const SUMMARY_WEIGHT = 0.28;

function dice(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let hit = 0;
  for (const token of left) if (right.has(token)) hit += 1;
  return (2 * hit) / (left.size + right.size);
}

function pairScore(left: IndexEntry, right: IndexEntry): number {
  // 归一化后主题完全相同，直接算同一件事，不必再看摘要。
  if (normTopic(left.topic) === normTopic(right.topic)) return 1;
  const topicScore = dice(similarityTokens(left.topic), similarityTokens(right.topic));
  const summaryScore = dice(similarityTokens(left.summary), similarityTokens(right.summary));
  return TOPIC_WEIGHT * topicScore + SUMMARY_WEIGHT * summaryScore;
}

function normTopic(topic: string): string {
  return String(topic ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

function tagsOf(entry: IndexEntry): string[] {
  return (entry.tags ?? []).map(tag => String(tag).trim()).filter(tag => tag !== '');
}

/** 规划阶段可附带真实正文；没有正文的纯 IndexEntry 调用仍退回摘要。 */
type EntryWithBody = IndexEntry & { readonly value?: string; readonly reason?: string };

/** 摘要取最长：保持既有口径（纯索引输入时摘要也是正文的近似长度）。 */
function richerEntry(left: EntryWithBody, right: EntryWithBody): EntryWithBody {
  const leftSummary = String(left.summary ?? '');
  const rightSummary = String(right.summary ?? '');
  if (leftSummary.length !== rightSummary.length) {
    return leftSummary.length > rightSummary.length ? left : right;
  }
  return String(left.lastReinforcedAt ?? '') >= String(right.lastReinforcedAt ?? '') ? left : right;
}

/** 真实正文取最长：规划阶段附带了正文时按正文长度，不能拿摘要长度代替。 */
function richerBodyEntry(left: EntryWithBody, right: EntryWithBody): EntryWithBody {
  const leftValue = left.value as string;
  const rightValue = right.value as string;
  if (leftValue.length !== rightValue.length) {
    return leftValue.length > rightValue.length ? left : right;
  }
  return String(left.lastReinforcedAt ?? '') >= String(right.lastReinforcedAt ?? '') ? left : right;
}

/** 合并后的标签：并集，保持首次出现顺序，去重，最多 6 个。 */
function mergeTags(cluster: readonly IndexEntry[]): string[] {
  const out: string[] = [];
  for (const entry of cluster) {
    for (const tag of tagsOf(entry)) {
      if (!out.includes(tag)) out.push(tag);
    }
  }
  return out.slice(0, 6);
}

export interface MergePlan {
  readonly survivor: IndexEntry;
  readonly merged: {
    readonly id: string;
    readonly topic: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly value: string;
    readonly reason: string;
  };
  readonly removed: readonly string[];
}

/**
 * 把一个簇合成一条。
 *
 * - 幸存者取「信息量最大」的：先看置顶，再看强化次数，最后看更新时间。
 * - 主题沿用幸存者的（不新造名字）；摘要取最长，正文取真实正文最长那条（不拿摘要冒充正文）。
 * - 标签取并集；若不足 3 个，用幸存者的标签补足（写入契约要求 3–6 个）。
 * - 强度不累加：rep 保持幸存者自己的值，避免凭空「强化」这些记忆。
 */
export function mergeCluster(cluster: readonly IndexEntry[]): MergePlan {
  if (!Array.isArray(cluster) || cluster.length < 2) {
    throw new TypeError('合并至少需要两条记忆');
  }
  const ordered = [...cluster].sort((left, right) => {
    if (left.pin !== right.pin) return left.pin ? -1 : 1;
    if ((left.rep ?? 0) !== (right.rep ?? 0)) return (right.rep ?? 0) - (left.rep ?? 0);
    return String(right.lastReinforcedAt ?? '').localeCompare(String(left.lastReinforcedAt ?? ''));
  });
  const survivor = ordered[0] as IndexEntry;
  // 必须对**全体成员**归约：richerEntry 只接两个参数，之前写成
  // `richerEntry(survivor, ...ordered.slice(1))`，第 3 条起被静默丢弃，
  // 簇里最长的摘要（往往就是信息量最大的那条）会随条目一起永久消失。
  const richestSummary = ordered.slice(1).reduce<EntryWithBody>((best, entry) => richerEntry(best, entry), survivor);
  const withBodies = ordered.filter((entry): entry is EntryWithBody =>
    typeof (entry as EntryWithBody).value === 'string' && (entry as EntryWithBody).value !== '');
  const bodySource = withBodies.length === 0
    ? richestSummary
    : withBodies.slice(1).reduce<EntryWithBody>((best, entry) => richerBodyEntry(best, entry), withBodies[0] as EntryWithBody);
  const survivorReason = typeof (survivor as EntryWithBody).reason === 'string'
    ? (survivor as EntryWithBody).reason as string
    : '';
  const bodySourceReason = typeof bodySource.reason === 'string' ? bodySource.reason : '';
  let tags = mergeTags(ordered);
  if (tags.length < 3) {
    for (const tag of tagsOf(survivor)) {
      if (!tags.includes(tag)) tags.push(tag);
    }
  }
  if (tags.length < 3) {
    for (const fallback of ['整合', '相似记忆', '合并']) {
      if (!tags.includes(fallback)) tags.push(fallback);
      if (tags.length >= 3) break;
    }
  }
  return {
    survivor,
    merged: {
      id: survivor.id,
      // 主题与摘要都从簇里**原样取**，不拼接、不改写。
      topic: survivor.topic,
      summary: richestSummary.summary,
      tags: tags.slice(0, 6),
      value: typeof bodySource.value === 'string' && bodySource.value !== '' ? bodySource.value : bodySource.summary,
      // 优先保留幸存者的真实 reason；它为空时至少保留被选中正文那条的真实 reason。
      reason: survivorReason !== '' ? survivorReason : bodySourceReason,
    },
    removed: ordered.slice(1).map(entry => entry.id),
  };
}

export interface ConsolidationMerge extends MergePlan {
  readonly score: number;
}

export interface ConsolidationPlan {
  readonly clusters: readonly (readonly IndexEntry[])[];
  readonly merges: readonly ConsolidationMerge[];
  readonly similarityScanned: number;
}

/**
 * 找相似簇。
 *
 * 用并查集把「相似度 ≥ threshold」的条目连成连通分量，再在每个分量内部按
 * **全连接**要求贪心拆成更小的簇（见 splitIntoCliques）：并查集的传递闭包会把
 * A~B、B~C 拉成一个分量，哪怕 A~C 远低于阈值，那样合并会吞掉 C 独有的主题。
 *
 * 保护：置顶条目**不会被移除**（它们只会当幸存者），
 * 这样用户显式钉住的那条不会因为相似度算法而消失。
 */
export function planConsolidation(input: {
  readonly entries: readonly IndexEntry[];
  readonly threshold?: number;
  readonly maxMerges?: number;
}): ConsolidationPlan {
  const entries: readonly IndexEntry[] = Array.isArray(input.entries) ? input.entries : [];
  const threshold = Number.isFinite(input.threshold) ? input.threshold as number : 0.58;
  const maxMerges = Number.isFinite(input.maxMerges) ? Math.max(0, Math.floor(input.maxMerges as number)) : 20;
  if (entries.length < 2) {
    return { clusters: [], merges: [], similarityScanned: 0 };
  }
  const parent = entries.map((_, index) => index);
  const find: (index: number) => number = index => {
    let root = index;
    while (parent[root] !== root) root = parent[root] as number;
    while (parent[index] !== root) {
      const next = parent[index] as number;
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const union = (left: number, right: number): void => {
    const a = find(left);
    const b = find(right);
    if (a !== b) parent[b] = a;
  };
  const pairs: { i: number; j: number; score: number }[] = [];
  /**
   * 只装「≥ 阈值」的边（双向）。拆簇时判定「候选与团内每个成员都达标」直接查这里，
   * 不新增任何成对相似度计算——现有扫描循环已经是增量式的，顺着它记就行。
   */
  const edges = new Map<number, { index: number; score: number }[]>();
  const link = (left: number, right: number, score: number): void => {
    for (const [a, b] of [[left, right], [right, left]] as const) {
      const list = edges.get(a) ?? [];
      list.push({ index: b, score });
      edges.set(a, list);
    }
  };
  let scanned = 0;
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      scanned += 1;
      const score = pairScore(entries[i] as IndexEntry, entries[j] as IndexEntry);
      if (score >= threshold) {
        pairs.push({ i, j, score });
        link(i, j, score);
        union(i, j);
      }
    }
  }
  /**
   * 把一个连通分量拆成若干「簇内全连接」的小簇（贪心团划分）。
   *
   * 为什么不直接拿连通分量当簇：并查集是传递闭包。实测 X~Y=0.8971、Y~Z=0.6400，
   * 但 X~Z 只有 0.4857（阈值 0.58），三条件仍被并成一簇，合并后 Z 的主题永久消失。
   * 现在以「簇内最小成对相似度 ≥ 阈值」为准：每轮取剩余顶点里连接最紧的当种子，
   * 再按与种子的分数从高到低收「与团内每个成员都达标」的候选；收不进来的留在剩余集合，
   * 下一轮当新种子或者作为孤立点原样保留（不删）。只查已算好的边，复杂度与成对数同阶。
   */
  const splitIntoCliques: (indices: readonly number[]) => number[][] = indices => {
    const inside = new Set(indices);
    const linksOf: (index: number) => { index: number; score: number }[] =
      index => (edges.get(index) ?? []).filter(edge => inside.has(edge.index));
    const remaining = new Set(indices);
    const out: number[][] = [];
    while (remaining.size >= 2) {
      let seed = -1;
      let seedDegree = 0;
      let seedBest = 0;
      for (const index of remaining) {
        let degree = 0;
        let best = 0;
        for (const edge of linksOf(index)) {
          if (!remaining.has(edge.index)) continue;
          degree += 1;
          if (edge.score > best) best = edge.score;
        }
        if (degree === 0) continue;
        // 先比连接条数，再比最高分；完全相同则保留先出现的，保证结果可复现。
        if (degree > seedDegree || (degree === seedDegree && best > seedBest)) {
          seed = index;
          seedDegree = degree;
          seedBest = best;
        }
      }
      if (seed < 0) break; // 剩下的都是孤立点，说不上是同一件事
      remaining.delete(seed);
      const clique = [seed];
      const candidates = linksOf(seed)
        .filter(edge => remaining.has(edge.index))
        .sort((left, right) => right.score - left.score);
      for (const candidate of candidates) {
        const joined = clique.every(member => (edges.get(member) ?? []).some(edge => edge.index === candidate.index));
        if (!joined) continue;
        clique.push(candidate.index);
        remaining.delete(candidate.index);
      }
      if (clique.length >= 2) out.push(clique);
    }
    return out;
  };
  const groups = new Map<number, number[]>();
  entries.forEach((_entry, index) => {
    const root = find(index);
    const list = groups.get(root) ?? [];
    list.push(index);
    groups.set(root, list);
  });
  const clusters: IndexEntry[][] = [];
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    for (const clique of splitIntoCliques(indices)) {
      const cluster = clique.map(index => entries[index] as IndexEntry);
      // 全部置顶的簇没有可删除对象，跳过。
      if (cluster.every(entry => entry.pin)) continue;
      clusters.push(cluster);
    }
  }
  // 先合并最像的：按簇内平均相似度降序，稳定排序。
  const scoreOf: (cluster: readonly IndexEntry[]) => number = cluster => {
    const ids = new Set(cluster.map(entry => entry.id));
    const related = pairs.filter(pair => ids.has((entries[pair.i] as IndexEntry).id) && ids.has((entries[pair.j] as IndexEntry).id));
    if (related.length === 0) return 0;
    return related.reduce((sum, pair) => sum + pair.score, 0) / related.length;
  };
  clusters.sort((left, right) => scoreOf(right) - scoreOf(left));
  const merges: ConsolidationMerge[] = [];
  let budget = maxMerges;
  for (const cluster of clusters) {
    if (budget <= 0) break;
    const plan = mergeCluster(cluster);
    // 置顶条目不得被移除：把它们从删除名单里摘掉。
    const removed = plan.removed.filter(id => entries.find(entry => entry.id === id)?.pin !== true);
    if (removed.length === 0) continue;
    // 单簇也受预算限制：大簇要拆成几次跑，不能一轮把预算全吃掉。
    const capped = removed.slice(0, budget);
    merges.push({ ...plan, removed: capped, score: scoreOf(cluster) });
    budget -= capped.length;
  }
  return { clusters, merges, similarityScanned: scanned };
}
