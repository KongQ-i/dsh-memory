/**
 * 方案 B 的统一确定性召回排序（B2/B3/B6/B13）。
 *
 * 打分框架（每段查询文本独立计算，全库语料只读）：
 * 1. 查询项 = 分词原子/二元组 + 语料标签短语（标签在查询原文里原样出现，如「记忆插件」
 *    「OpenCode Go」「dsh-memory」）。停用词不计权；指令/承接类填充词只给小权重；
 *    纯数字不入项；语料里从未出现的词（df=0）不计入分母，避免自然语言里的大量跨词碎片
 *    稀释所有候选的覆盖率。
 * 2. 词权 = 候选池全库文档频率的平滑 IDF（BM25 风格，df=N 时仍为正数，保证小库与
 *    短查询可用）× 段权重 × 填充词权重。
 * 3. 每个查询项对一篇记忆分别计算标签命中等级（exact=1，prefix=tag_prefix/tag_exact）
 *    与摘要命中（仅当 R ≥ summary_gate_strength）。覆盖率 = 命中词权 / 全部有效查询词权。
 * 4. 原始分 = (tag_exact × 标签覆盖率^0.4 + min(summary_per_word × 命中摘要词数, summary_cap)
 *    × 摘要覆盖率^0.5) × (0.4 + R)；标签 exact（含短语 exact）时再用
 *    exact_floor × 总覆盖率^0.4 兜底。覆盖率取凹幂：强而精的命中不被自然语言里的
 *    无关词拖死，而只靠通用词撑起的覆盖率依然很低，难以单独过线。
 * 5. 资格 = 该段基准分 ≥ recall_threshold（时间系数之前判一次，时间降分后不再二次砍）。
 *    绝对分数仍沿用原有配置的量纲，recall_threshold / tag_exact / tag_prefix / tag_assoc /
 *    summary_per_word / summary_cap / summary_gate_strength / exact_floor / display_timezone
 *    均照常生效（tag_assoc 与旧实现一样暂无提供者，不产生 assoc 命中）。
 *
 * 当前消息与历史：当前消息各段权重 1；历史轮次按调用方给定权重（默认越近越高、最高 0.5）。
 * - 只要当前消息有候选独立过线，只返回这些候选；历史只能按「历史分 × 权重」提升其中
 *   候选的顺序（旧话题相关但当前不相关的记忆不会混入）。当前消息 topical 时旧话题不越权。
 * - 当前消息没有任何候选独立过线（例如只说「继续」/「那个」）时，回退到历史：取在某一
 *   历史轮次上独立过线的候选，按「历史分 × 该轮权重」排序。资格仍在各段自身基准分上判定，
 *   段权重只影响顺序分（所以历史兜底返回的 score 可以低于阈值，与时间软降分同一口径）。
 *
 * 多样性（selectRecall）：先 rankRecall 得到已合格的相关性顺序，再只在合格集合内做
 * IDF 感知的 MMR（复用 retrieval.ts 的惰性实现），通用标签不会再让高相关条目互相推挤，
 * 更不会把未过线的噪音抬上来。为防大库无界开销，多样性只在相关性前 poolSize 条内重排
 * （默认 120），其余候选按相关性顺序追加，不丢候选。
 *
 * 全程确定性纯函数：不读时钟以外的外部状态、不联网、不用向量/模型，不修改入参。
 */
import { DEFAULT_CONFIG } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry, MatchKind, RecallResult, UtcInstant } from '../contracts.ts';
import { createDecayPolicy } from './decay.ts';
import type { DecayPolicy } from './decay.ts';
import { iterateDiversifyRecall } from './retrieval.ts';
import { countSummaryWordHits, parseTimeHint } from './text-match.ts';
import type { TimeHint } from './text-match.ts';
import { normalizePhrase, phraseAtoms, tokenize } from './tokenize.ts';

/** 一段历史查询：原始文本 + 相对权重（0..1；当前消息固定为 1）。 */
export interface RecallHistoryItem {
  readonly text: string;
  readonly weight?: number;
}

/** 统一查询输入：当前真实用户文本（单串或多段），以及可选的近轮真实历史（旧→新）。 */
export interface RecallTextQuery {
  readonly current: string | readonly string[];
  readonly history?: readonly (string | RecallHistoryItem)[];
}

export type RecallQueryInput = string | RecallTextQuery;

export interface SelectRecallOptions {
  /** MMR 多样性系数，默认 0.35；0 = 纯相关性顺序。 */
  readonly lambda?: number;
  /** 只产出前 N 条最终结果（惰性前缀；省略返回全部）。 */
  readonly limit?: number;
  /** 只在相关性前 N 条内做多样性重排，默认 120；0 关闭多样性。 */
  readonly poolSize?: number;
}

export interface RankRecallByTokensOptions {
  /** 原始查询文本（用于多词标签短语 exact 与时间提示的独立词/引号判定）。 */
  readonly text?: string;
}

const TAG_EXPONENT = 0.51;
const SUMMARY_EXPONENT = 0.5;
const WEAK_TERM_WEIGHT = 0.15;
const HISTORY_WEIGHT_BASE = 0.5;
const WINDOW_INSIDE = 1.25;
const WINDOW_OUTSIDE = 0.85;
const DEFAULT_LAMBDA = 0.35;
/** 满覆盖的摘要通道可拿到的等价“满额命中词槽”数：默认 summary_cap / summary_per_word ≈ 3.33。 */
const SUMMARY_CREDIT_SLOTS = DEFAULT_CONFIG.summary_cap / DEFAULT_CONFIG.summary_per_word;
/** exact 兜底折扣：总命中覆盖率不足该比例时按比例线性折减，避免通用词 exact 标签白拿满额兜底。 */
const EXACT_FLOOR_COVERAGE = 0.2;
/** 语料内文档频率不超过该比例的词视为「高区分度词」。 */
const RARE_DF_RATIO = 0.05;
/** 摘要通道里命中高区分度词时的额外加成（按 idf/idfMax 比例，0..1）。 */
const DISTINCTIVE_SUMMARY_WEIGHT = 0.21;

/** 多样性只在相关性前 N 条内重排，避免大候选集上无界 O(n²) 相似度计算。 */
export const DEFAULT_DIVERSITY_POOL = 120;

// 纯功能词：权重 0（不进入分母与命中）。只收虚词/代词/疑问词，不收领域实词。
const STOP_TERMS: ReadonlySet<string> = new Set([
  '的', '了', '吗', '呢', '吧', '啊', '呀', '哦', '嗯', '着', '过', '们', '这', '那', '哪', '谁', '么',
  '之', '其', '此', '该', '等', '地', '得', '与', '和', '及', '或', '在', '有', '是', '我', '你', '他',
  '她', '它', '就', '都', '也', '很', '更', '最', '又', '再', '还', '只', '不', '没', '无', '会', '要',
  '把', '被', '让', '给', '对', '到', '从', '向',
  '是否', '存在', '有无', '没有', '不是', '能否', '可否', '可以', '怎样', '怎么', '如何', '什么', '哪些', '哪个',
  '为什么', '关于', '对于', '还有', '然后', '但是', '因为', '所以', '如果', '那么', '就是', '还是',
  '已经', '现在', '目前', '当前', '我们', '你们', '他们', '它们', '自己', '这个', '那个', '这些',
  '那些', '一点', '一些', '一个', '一种', '一样', '之前', '之后', '以后', '以前', '里面', '其中',
  '其他', '其它', '另外', '并且', '或者', '而是', '不过', '只是', '只有', '需要', '应该', '请问',
  '一下', '以及', '的话', '之类', '等等',
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'to', 'of', 'and', 'or',
  'in', 'on', 'at', 'for', 'with', 'from', 'by', 'as', 'it', 'this', 'that', 'these', 'those', 'i',
  'you', 'we', 'they', 'he', 'she', 'me', 'my', 'your', 'our', 'their', 'not', 'no', 'but', 'if',
  'then', 'than', 'so', 'how', 'what', 'why', 'when', 'where', 'which', 'who', 'please', 'check',
  'whether', 'exist', 'exists', 'there', 'here', 'about', 'into', 'over', 'under', 'again', 'also',
  'too', 'very', 'just', 'only', 'some', 'any', 'all', 'more', 'most', 'such', 'own', 'same', 'each',
  'few', 'other', 'while', 'during', 'before', 'after', 'above', 'below', 'up', 'down', 'out', 'off',
  'between', 'through', 'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'should', 'would',
  'will', 'shall', 'may', 'might', 'know',
]);

/** 指令/承接类填充词：允许单独查询时仍能靠它们召回，但不能靠它们主导排序。 */
const WEAK_TERMS: ReadonlySet<string> = new Set([
  '检查', '查看', '看看', '分析', '说明', '解释', '告诉', '列出', '查找', '搜索', '查询',
  '帮我', '帮忙', '继续', '接着', '下一步', '开始', '好的', '再来',
]);

/**
 * 承接/填充词表（用于判断当前消息是否只是「继续」「然后呢」这类依赖上文的指令）：
 * 去掉标点后若整句完全由这些词拼成，才允许在当前无命中时回退到历史主题。
 * 只要当前消息还带有任何其他实词（哪怕是库里查不到的新话题），就不会拿旧话题来凑数。
 */
const CONTINUATION_WORDS: readonly string[] = [
  '继续推进', '继续完成', '继续处理', '继续执行', '继续一下', '继续做', '继续来', '继续吧',
  '接着做', '接着来', '接着吧', '再来一次', '按原计划', '按计划', '照着做', '照做', '按这个来',
  '按上面的来', '按前面的来', '按这个', '按上面', '按前面', '帮我', '帮忙', '下一步', '继续', '接着',
  '然后', '往下', '开始', '好的', '可以', '再来', '看看', '试试', '一下', '刚才', '上面', '前面',
  '那个', '这个', '这些', '那些', '同样', '一样', '如此', '这么', '那么', '这样', '那样', '推进',
  '完成', '处理', '执行', '开始吧', '来吧', '做吧', '做', '弄', '搞', '干', '来', '再', '又', '也',
  '就', '按', '照', '吧', '呢', '啊', '呀', '哦', '嗯', '好', '行', '是', '的', '了', '走起', '动手',
  '今天', '昨天', '前天', '本周', '这周', '上周', '本月', '这个月', '上个月', '最近', '现在',
].sort((left, right) => right.length - left.length);

/** 当前消息是否只是承接/填充词（不含任何需要检索的新实词）。 */
function isContinuationOnly(currentTexts: readonly string[]): boolean {
  if (currentTexts.length === 0)
    return true;
  let rest = currentTexts.join('').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  let changed = true;
  while (changed && rest !== '') {
    changed = false;
    for (const word of CONTINUATION_WORDS) {
      if (rest.startsWith(word)) {
        rest = rest.slice(word.length);
        changed = true;
        break;
      }
    }
  }
  return rest === '';
}

const DIGIT_ONLY = /^\p{N}+$/u;
const HAN = /\p{Script=Han}/u;
const HAN_RUN = /\p{Script=Han}+/gu;
const ALNUM_RUN = /[\p{L}\p{N}]+/gu;
const LETTER = /\p{L}/u;

function isCjkTerm(term: string): boolean {
  return HAN.test(term);
}

function countHan(text: string): number {
  let count = 0;
  for (const char of text) {
    if (HAN.test(char))
      count += 1;
  }
  return count;
}

function countLetters(text: string): number {
  let count = 0;
  for (const char of text) {
    if (LETTER.test(char))
      count += 1;
  }
  return count;
}

interface TagPhrase {
  readonly rawLower: string;
  readonly normalized: string;
}

interface PreparedEntry {
  readonly entry: IndexEntry;
  readonly tags: readonly string[];
  readonly tagKeys: readonly string[];
  readonly summary: string;
  readonly summaryLower: string;
  readonly summaryRuns: ReadonlySet<string>;
  readonly summaryPairs: ReadonlySet<string>;
  readonly strength: number;
  readonly createdMs: number;
}

interface TokenTerm {
  readonly kind: 'token';
  readonly text: string;
  readonly weak: number;
  readonly summaryEligible: boolean;
  /** CJK 且不是恰好两个汉字：摘要命中用 includes 逐个核对。 */
  readonly longSummary: boolean;
}

interface PhraseTerm {
  readonly kind: 'phrase';
  readonly weak: number;
  readonly normalized: string;
  /** 传给 countSummaryWordHits 的等价写法（连字符 / 空格 / 原文）。 */
  readonly summaryCandidates: readonly string[];
}

type SegmentTerm = TokenTerm | PhraseTerm;

interface MatchRecord {
  readonly index: number;
  readonly exact: boolean;
  readonly prefix: boolean;
  readonly summary: boolean;
}

interface SegmentHit {
  readonly base: number;
  readonly match: MatchKind;
  readonly strength: number;
}

interface QualifiedHit {
  readonly base: number;
  readonly match: MatchKind;
}

function prepareEntries(entries: readonly IndexEntry[], now: UtcInstant, decay: DecayPolicy): PreparedEntry[] {
  return entries.map((entry) => {
    const tags = Array.isArray(entry.tags) ? entry.tags : [];
    const tagKeys = [...new Set(tags
      .filter((tag): tag is string => typeof tag === 'string')
      .map(tag => normalizePhrase(tag))
      .filter(key => key !== ''))];
    const summary = typeof entry.summary === 'string' ? entry.summary : '';
    const summaryLower = summary.toLowerCase();
    const summaryRuns = new Set<string>();
    for (const match of summaryLower.matchAll(ALNUM_RUN))
      summaryRuns.add(match[0]);
    const summaryPairs = new Set<string>();
    for (const match of summaryLower.matchAll(HAN_RUN)) {
      const chars = [...match[0]];
      for (let index = 0; index + 1 < chars.length; index += 1)
        summaryPairs.add(`${chars[index] as string}${chars[index + 1] as string}`);
    }
    return {
      entry,
      tags,
      tagKeys,
      summary,
      summaryLower,
      summaryRuns,
      summaryPairs,
      strength: decay.evaluate(entry, now).strength,
      createdMs: Date.parse(entry.createdAt ?? ''),
    };
  });
}

function collectTagVocabulary(prepared: readonly PreparedEntry[]): TagPhrase[] {
  const seen = new Set<string>();
  const vocabulary: TagPhrase[] = [];
  for (const doc of prepared) {
    for (const tag of doc.tags) {
      if (typeof tag !== 'string')
        continue;
      const rawLower = tag.trim().toLowerCase();
      if (rawLower.length < 2 || seen.has(rawLower))
        continue;
      seen.add(rawLower);
      const normalized = normalizePhrase(tag);
      if (normalized !== '')
        vocabulary.push({ rawLower, normalized });
    }
  }
  return vocabulary;
}

function analyzeSegment(
  text: string | undefined,
  tokensOverride: readonly string[] | undefined,
  vocabulary: readonly TagPhrase[],
): SegmentTerm[] {
  const tokens = tokensOverride !== undefined
    ? tokensOverride.filter((token): token is string => typeof token === 'string')
    : tokenize(text ?? '');
  const terms: SegmentTerm[] = [];
  const tokenTerms: TokenTerm[] = [];
  const tokenSeen = new Set<string>();
  const normalizedTokens = new Set<string>();
  for (const token of tokens)
    normalizedTokens.add(normalizePhrase(token));
  for (const token of tokens) {
    if (token === '' || DIGIT_ONLY.test(token) || STOP_TERMS.has(token))
      continue;
    if (!isCjkTerm(token) && [...token].length < 2)
      continue;
    if (tokenSeen.has(token))
      continue;
    tokenSeen.add(token);
    const cjk = isCjkTerm(token);
    const han = cjk ? countHan(token) : 0;
    const chars = [...token];
    const summaryEligible = cjk ? han >= 2 : countLetters(token) >= 3;
    const term: TokenTerm = {
      kind: 'token',
      text: token,
      weak: WEAK_TERMS.has(token) ? WEAK_TERM_WEIGHT : 1,
      summaryEligible,
      longSummary: cjk && summaryEligible && !(han === 2 && chars.length === 2),
    };
    tokenTerms.push(term);
  }
  const rawText = text ?? '';
  const rawLowerText = rawText.toLowerCase();
  /** 已被短语概念覆盖的区间；区间内的大词组不再作为独立查询词重复计权。 */
  const covered: { readonly start: number; readonly end: number }[] = [];
  if (rawLowerText !== '' && vocabulary.length > 0) {
    // 语料标签在查询原文里原样出现 → 短语概念；长短语优先，完全落在已选短语内的较短标签不重复入选。
    const candidates = vocabulary
      .filter((tag) => {
        const p = tag.normalized;
        if (p === '' || tag.rawLower.length < 2)
          return false;
        const separator = p.includes('-');
        if (!separator && !isCjkTerm(p))
          return false; // 单个拉丁词标签由 token 通道处理（避免 go 命中 google）
        if (tokenSeen.has(tag.rawLower) || normalizedTokens.has(p))
          return false; // 查询本身就是这个标签/词：token 通道已能 exact
        return true;
      })
      .map(tag => ({ tag, variants: [...new Set([tag.rawLower, phraseAtoms(tag.rawLower).join('-'), phraseAtoms(tag.rawLower).join('_'), phraseAtoms(tag.rawLower).join(' ')])] }))
      .sort((left, right) => right.tag.rawLower.length - left.tag.rawLower.length || left.tag.rawLower.localeCompare(right.tag.rawLower));
    const phraseSeen = new Set<string>();
    const isCovered = (start: number, end: number): boolean =>
      covered.some(span => start >= span.start && end <= span.end);
    for (const { tag, variants } of candidates) {
      const p = tag.normalized;
      if (phraseSeen.has(p))
        continue;
      const spans: { readonly start: number; readonly end: number }[] = [];
      for (const variant of variants) {
        if (variant === '')
          continue;
        let from = 0;
        while (from <= rawLowerText.length - variant.length) {
          const at = rawLowerText.indexOf(variant, from);
          if (at < 0)
            break;
          const end = at + variant.length;
          if (!isCovered(at, end) && !spans.some(span => at >= span.start && end <= span.end))
            spans.push({ start: at, end });
          from = at + 1;
        }
      }
      if (spans.length === 0)
        continue;
      phraseSeen.add(p);
      for (const span of spans)
        covered.push(span);
      const candidates = [...new Set([p, tag.rawLower, phraseAtoms(tag.rawLower).join(' ')])].filter(item => item !== '');
      terms.push({ kind: 'phrase', weak: 1, normalized: p, summaryCandidates: candidates });
    }
  }
  // 只出现在某个已选短语内部的大词组/词片段（如「记忆插件」里的「忆插」「插件」「回机」）不再单独计权；
  // 在短语之外还有出现的大词组（如原问题里第二个独立的「记忆」）保留；位于短语开头的前缀词
  // （「回复流程」里的「回复」、「dsh-memory」里的「dsh」）保留为前缀匹配用，便于命中
  // 「回复语言」「dsh-memory-legacy」这类共享前缀的标签；当某标签已由短语 exact/prefix 命中时，
  // scoreSegment 不会再让该前缀在同一标签上重复计分。
  for (const term of tokenTerms) {
    if (covered.length === 0) {
      terms.push(term);
      continue;
    }
    const occurrences: { readonly start: number; readonly end: number }[] = [];
    let from = 0;
    while (from <= rawLowerText.length - term.text.length) {
      const at = rawLowerText.indexOf(term.text, from);
      if (at < 0)
        break;
      occurrences.push({ start: at, end: at + term.text.length });
      from = at + 1;
    }
    const keep = occurrences.length === 0 || occurrences.some((span) => {
      const cover = covered.find(item => span.start >= item.start && span.end <= item.end);
      if (cover === undefined)
        return true; // 短语外还有独立出现
      return span.start === cover.start && span.end < cover.end; // 短语开头的前缀词
    });
    if (keep)
      terms.push(term);
  }
  return terms;
}

function scoreSegment(prepared: readonly PreparedEntry[], terms: readonly SegmentTerm[], config: MemoryConfig): Map<number, SegmentHit> {
  const hits = new Map<number, SegmentHit>();
  if (terms.length === 0 || prepared.length === 0)
    return hits;
  const tokenIndex = new Map<string, number>();
  const longCjk: { readonly index: number; readonly text: string }[] = [];
  const phraseInfos: { readonly index: number; readonly normalized: string; readonly summaryCandidates: readonly string[] }[] = [];
  terms.forEach((term, index) => {
    if (term.kind === 'token') {
      tokenIndex.set(term.text, index);
      if (term.longSummary)
        longCjk.push({ index, text: term.text });
    }
    else {
      phraseInfos.push({ index, normalized: term.normalized, summaryCandidates: term.summaryCandidates });
    }
  });
  const termCount = terms.length;
  const df = new Array<number>(termCount).fill(0);
  const records: MatchRecord[][] = prepared.map(() => []);
  for (let docIndex = 0; docIndex < prepared.length; docIndex += 1) {
    const doc = prepared[docIndex]!;
    const flags = new Map<number, { exact: boolean; prefix: boolean; summary: boolean }>();
    // IDF 的文档频率按词法出现统计，与下方「同一标签不重复计分」的抑制规则无关：
    // 否则被短语抑制掉的 token 会显得更稀有、权重虚高。
    const dfSeen = new Set<number>();
    const flagsFor = (index: number): { exact: boolean; prefix: boolean; summary: boolean } => {
      let found = flags.get(index);
      if (found === undefined) {
        found = { exact: false, prefix: false, summary: false };
        flags.set(index, found);
      }
      return found;
    };
    // 标签：一篇记忆的每个标签最多归给一个查询概念——已有短语概念命中该标签时，
    // 不再让该标签里的通用大词组重复计分（如标签「记忆插件」命中短语后不再另算「记忆」前缀）。
    for (const tagKey of doc.tagKeys) {
      const exactIndex = tokenIndex.get(tagKey);
      if (exactIndex !== undefined)
        dfSeen.add(exactIndex);
      const tokenPrefixHits: number[] = [];
      const chars = [...tagKey];
      for (let length = 1; length < chars.length; length += 1) {
        const prefixIndex = tokenIndex.get(chars.slice(0, length).join(''));
        if (prefixIndex !== undefined) {
          tokenPrefixHits.push(prefixIndex);
          dfSeen.add(prefixIndex);
        }
      }
      let matchedByPhrase = false;
      for (const phrase of phraseInfos) {
        if (tagKey === phrase.normalized) {
          dfSeen.add(phrase.index);
          flagsFor(phrase.index).exact = true;
          matchedByPhrase = true;
        }
        else if (tagKey.startsWith(phrase.normalized)) {
          dfSeen.add(phrase.index);
          flagsFor(phrase.index).prefix = true;
          matchedByPhrase = true;
        }
      }
      if (matchedByPhrase)
        continue;
      if (exactIndex !== undefined)
        flagsFor(exactIndex).exact = true;
      for (const prefixIndex of tokenPrefixHits)
        flagsFor(prefixIndex).prefix = true;
    }
    // 摘要：与 countSummaryWordHits 同口径——CJK 至少 2 个汉字按子串；拉丁/数字整词边界且至少 3 个字母。
    for (const run of doc.summaryRuns) {
      const index = tokenIndex.get(run);
      if (index !== undefined && (terms[index] as TokenTerm).summaryEligible) {
        dfSeen.add(index);
        flagsFor(index).summary = true;
      }
    }
    for (const pair of doc.summaryPairs) {
      const index = tokenIndex.get(pair);
      if (index !== undefined) {
        dfSeen.add(index);
        flagsFor(index).summary = true;
      }
    }
    for (const item of longCjk) {
      if (doc.summaryLower.includes(item.text)) {
        dfSeen.add(item.index);
        flagsFor(item.index).summary = true;
      }
    }
    for (const phrase of phraseInfos) {
      // 短语概念的摘要出现只计入 IDF 文档频率；摘要命中由保留下来的前缀词/原子词计分，
      // 避免同一段原文既算「记忆插件」又算「记忆」「插件」而把通用短语噪声抬高。
      if (countSummaryWordHits(doc.summary, phrase.summaryCandidates) > 0)
        dfSeen.add(phrase.index);
    }
    const docRecords = records[docIndex]!;
    for (const [index, flag] of flags) {
      if (!flag.exact && !flag.prefix && !flag.summary)
        continue;
      docRecords.push({ index, exact: flag.exact, prefix: flag.prefix, summary: flag.summary });
    }
    for (const index of dfSeen)
      df[index] = (df[index] ?? 0) + 1;
  }
  const total = prepared.length;
  const importance = new Array<number>(termCount).fill(0);
  const idfValues = new Array<number>(termCount).fill(0);
  let queryMass = 0;
  for (let index = 0; index < termCount; index += 1) {
    const count = df[index] ?? 0;
    if (count === 0)
      continue;
    const idf = Math.log(1 + (total - count + 0.5) / (count + 0.5));
    idfValues[index] = idf;
    const weight = idf * (terms[index] as SegmentTerm).weak;
    importance[index] = weight;
    queryMass += weight;
  }
  if (!(queryMass > 0))
    return hits;
  const rareDf = Math.max(1, Math.floor(total * RARE_DF_RATIO));
  const idfMax = Math.log(1 + (total - 0.5) / 1.5);
  const prefixRatio = config.tag_exact > 0 ? Math.min(1, config.tag_prefix / config.tag_exact) : 0;
  for (let docIndex = 0; docIndex < prepared.length; docIndex += 1) {
    const docRecords = records[docIndex]!;
    if (docRecords.length === 0)
      continue;
    const doc = prepared[docIndex]!;
    const strength = doc.strength;
    const summaryOpen = strength >= config.summary_gate_strength;
    let tagWeighted = 0;
    let summaryWeighted = 0;
    let hitWeighted = 0;
    let maxRareSummary = 0;
    let bestTag: 'exact' | 'prefix' | null = null;
    let matched = false;
    for (const record of docRecords) {
      const weight = importance[record.index] ?? 0;
      if (weight <= 0)
        continue;
      if (record.exact) {
        tagWeighted += weight;
        bestTag = 'exact';
      }
      else if (record.prefix) {
        tagWeighted += weight * prefixRatio;
        if (bestTag === null)
          bestTag = 'prefix';
      }
      const summaryHit = record.summary && summaryOpen;
      if (summaryHit) {
        summaryWeighted += weight;
        // 高区分度单词的摘要命中：按 idf 相对语料最大 idf 的比例记一个独立加成，
        // 避免「一个很少见的词命中摘要，却因为查询里其它词多而被覆盖率压到线下」。
        if ((df[record.index] ?? 0) <= rareDf && idfMax > 0) {
          const ratio = (idfValues[record.index] ?? 0) / idfMax;
          if (ratio > maxRareSummary)
            maxRareSummary = ratio;
        }
      }
      if (record.exact || record.prefix || summaryHit) {
        hitWeighted += weight;
        matched = true;
      }
    }
    if (!matched)
      continue;
    const tagCoverage = tagWeighted / queryMass;
    const summaryCoverage = summaryWeighted / queryMass;
    const hitCoverage = hitWeighted / queryMass;
    const tagScore = config.tag_exact * Math.pow(tagCoverage, TAG_EXPONENT);
    // 摘要通道：满覆盖拿满 summary_cap；summary_per_word 控制单位摘要权重（等价 ~cap/per_word 个满额词槽）。
    const summaryScore = Math.min(
      config.summary_cap,
      config.summary_per_word * SUMMARY_CREDIT_SLOTS
        * (Math.pow(summaryCoverage, SUMMARY_EXPONENT) + DISTINCTIVE_SUMMARY_WEIGHT * maxRareSummary),
    );
    let base = (tagScore + summaryScore) * (0.4 + strength);
    if (bestTag === 'exact')
      base = Math.max(base, config.exact_floor * Math.min(1, hitCoverage / EXACT_FLOOR_COVERAGE));
    if (!(base > 0) || !Number.isFinite(base))
      continue;
    hits.set(docIndex, { base, match: bestTag ?? 'summary', strength });
  }
  return hits;
}

interface NormalizedHistory {
  readonly text: string;
  readonly weight: number;
}

function normalizeQuery(query: RecallQueryInput): { current: string[]; history: NormalizedHistory[] } {
  if (typeof query === 'string')
    return { current: query.trim() === '' ? [] : [query], history: [] };
  if (query === null || typeof query !== 'object')
    return { current: [], history: [] };
  const rawCurrent: readonly unknown[] = typeof query.current === 'string'
    ? [query.current]
    : Array.isArray(query.current) ? query.current : [];
  const current = rawCurrent.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
  const rawHistory: readonly unknown[] = Array.isArray(query.history) ? query.history : [];
  const valid: { readonly text: string; readonly explicit: number | undefined }[] = [];
  for (const item of rawHistory) {
    if (typeof item === 'string') {
      if (item.trim() !== '')
        valid.push({ text: item, explicit: undefined });
      continue;
    }
    if (item === null || typeof item !== 'object')
      continue;
    const candidate = item as { readonly text?: unknown; readonly weight?: unknown };
    if (typeof candidate.text !== 'string' || candidate.text.trim() === '')
      continue;
    const explicit = typeof candidate.weight === 'number' && Number.isFinite(candidate.weight) ? candidate.weight : undefined;
    valid.push({ text: candidate.text, explicit });
  }
  const count = valid.length;
  const history: NormalizedHistory[] = [];
  valid.forEach((item, index) => {
    const rawWeight = item.explicit !== undefined
      ? item.explicit
      : HISTORY_WEIGHT_BASE * (index + 1) / Math.max(1, count);
    const weight = Math.min(1, Math.max(0, rawWeight));
    if (weight > 0)
      history.push({ text: item.text, weight });
  });
  return { current, history };
}

function withinWindow(createdMs: number, hint: TimeHint): boolean {
  if (!Number.isFinite(createdMs))
    return false;
  const since = Date.parse(hint.since);
  const until = Date.parse(hint.until);
  if (!Number.isFinite(since) || !Number.isFinite(until))
    return false;
  return createdMs >= since && createdMs <= until;
}

function toResult(doc: PreparedEntry, base: number, match: MatchKind, hint: TimeHint | null): RecallResult {
  const factor = hint === null ? 1 : (withinWindow(doc.createdMs, hint) ? WINDOW_INSIDE : WINDOW_OUTSIDE);
  return {
    id: doc.entry.id,
    topic: doc.entry.topic,
    summary: doc.entry.summary,
    tags: doc.entry.tags,
    strength: doc.strength,
    match,
    score: base * factor,
  };
}

function sortResults(results: RecallResult[]): RecallResult[] {
  return results.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
}

/**
 * 统一纯相关性排序（不做 MMR）：全库 IDF 加权标签/摘要覆盖率 + 短语 exact + 当前/历史分级
 * + 时间软因子。只返回已过线的候选；时间系数可能让最终 score 低于 recall_threshold。
 */
export function rankRecall(
  entries: readonly IndexEntry[],
  query: RecallQueryInput,
  now: UtcInstant,
  decay?: DecayPolicy,
  config?: MemoryConfig,
): readonly RecallResult[] {
  const resolved = config ?? DEFAULT_CONFIG;
  if (!Array.isArray(entries) || entries.length === 0)
    return [];
  const policy = decay ?? createDecayPolicy(resolved);
  const parsed = normalizeQuery(query);
  if (parsed.current.length === 0 && parsed.history.length === 0)
    return [];
  const prepared = prepareEntries(entries, now, policy);
  const vocabulary = collectTagVocabulary(prepared);
  const threshold = resolved.recall_threshold;

  // 时间提示只看当前用户消息原文，历史里旧的时间词不会重新生效。
  let hint: TimeHint | null = null;
  if (parsed.current.length > 0) {
    const currentText = parsed.current.join('\n');
    hint = parseTimeHint(tokenize(currentText), now, resolved.display_timezone, currentText);
  }

  const currentBase = new Map<number, SegmentHit>();
  const currentQualified = new Set<number>();
  for (const text of parsed.current) {
    const terms = analyzeSegment(text, undefined, vocabulary);
    const hits = scoreSegment(prepared, terms, resolved);
    for (const [index, hit] of hits) {
      const previous = currentBase.get(index);
      if (hit.base >= threshold)
        currentQualified.add(index);
      if (previous === undefined || hit.base > previous.base)
        currentBase.set(index, hit);
    }
  }
  const historyBoost = new Map<number, number>();
  const historyQualified = new Map<number, QualifiedHit>();
  for (const item of parsed.history) {
    const terms = analyzeSegment(item.text, undefined, vocabulary);
    const hits = scoreSegment(prepared, terms, resolved);
    for (const [index, hit] of hits) {
      const weighted = hit.base * item.weight;
      const boosted = historyBoost.get(index);
      if (boosted === undefined || weighted > boosted)
        historyBoost.set(index, weighted);
      if (hit.base >= threshold) {
        const qualified = historyQualified.get(index);
        if (qualified === undefined || weighted > qualified.base)
          historyQualified.set(index, { base: weighted, match: hit.match });
      }
    }
  }

  const results: RecallResult[] = [];
  if (currentQualified.size > 0) {
    // 当前消息能独立召回：历史只用来调整这些合格候选的相对顺序，不引入旧话题的纯历史命中。
    for (const index of currentQualified) {
      const currentHit = currentBase.get(index)!;
      const boosted = historyBoost.get(index);
      const useHistory = boosted !== undefined && boosted > currentHit.base;
      results.push(toResult(prepared[index]!, useHistory ? boosted : currentHit.base, currentHit.match, hint));
    }
  }
  else if (isContinuationOnly(parsed.current)) {
    // 只有「继续 / 然后呢」这类完全依赖上文的承接指令，才在当前无命中时回退到历史主题；
    // 明确的新问题（哪怕库里没有命中，如「量子纠缠 火星殖民」）保持空结果，不拿旧话题凑数。
    for (const [index, qualified] of historyQualified)
      results.push(toResult(prepared[index]!, qualified.base, qualified.match, hint));
  }
  return sortResults(results);
}

/**
 * 旧 `RecallQuery` / `tokens` 形态的兼容入口：纯相关性（无 MMR），其余与 `rankRecall` 相同。
 * 传入 `options.text` 时支持多词标签短语 exact 与基于原文的时间提示判定。
 */
export function rankRecallByTokens(
  entries: readonly IndexEntry[],
  tokens: readonly string[],
  now: UtcInstant,
  decay?: DecayPolicy,
  config?: MemoryConfig,
  options: RankRecallByTokensOptions = {},
): readonly RecallResult[] {
  const resolved = config ?? DEFAULT_CONFIG;
  if (!Array.isArray(entries) || entries.length === 0)
    return [];
  const policy = decay ?? createDecayPolicy(resolved);
  const tokenList = Array.isArray(tokens) ? tokens.filter((token): token is string => typeof token === 'string') : [];
  if (tokenList.length === 0)
    return [];
  const prepared = prepareEntries(entries, now, policy);
  const vocabulary = options.text !== undefined && options.text.trim() !== '' ? collectTagVocabulary(prepared) : [];
  const terms = analyzeSegment(options.text, tokenList, vocabulary);
  const hits = scoreSegment(prepared, terms, resolved);
  const hint = parseTimeHint(tokenList, now, resolved.display_timezone, options.text);
  const results: RecallResult[] = [];
  for (const [index, hit] of hits) {
    if (hit.base >= resolved.recall_threshold)
      results.push(toResult(prepared[index]!, hit.base, hit.match, hint));
  }
  return sortResults(results);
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

function normalizePool(poolSize: number | undefined, total: number): number {
  if (poolSize === undefined || !Number.isFinite(poolSize))
    return Math.min(DEFAULT_DIVERSITY_POOL, total);
  if (!(poolSize > 0))
    return 0;
  return Math.min(total, Math.floor(poolSize));
}

/**
 * 最终共享入口的惰性版本（先算完整相关性与资格一次，再按需产出 MMR 前缀）。
 * 自动注入按行数/token 预算提前停止时不会继续做后续相似度比较。
 */
export function* iterateSelectRecall(
  entries: readonly IndexEntry[],
  query: RecallQueryInput,
  now: UtcInstant,
  decay?: DecayPolicy,
  config?: MemoryConfig,
  options: SelectRecallOptions = {},
): Generator<RecallResult, void, undefined> {
  const ranked = rankRecall(entries, query, now, decay, config);
  const maxOut = normalizeLimit(options.limit, ranked.length);
  if (maxOut === 0)
    return;
  const poolSize = normalizePool(options.poolSize, ranked.length);
  let yielded = 0;
  if (poolSize > 0) {
    const pool = ranked.slice(0, poolSize);
    for (const item of iterateDiversifyRecall(pool, {
      lambda: options.lambda ?? DEFAULT_LAMBDA,
      weighting: 'idf',
    })) {
      if (yielded >= maxOut)
        return;
      yielded += 1;
      yield item;
    }
  }
  for (let index = poolSize; index < ranked.length; index += 1) {
    if (yielded >= maxOut)
      return;
    yielded += 1;
    yield ranked[index]!;
  }
}

/**
 * 自动注入与手工 `memory_recall` 共用的最终入口：
 * `rankRecall`（相关性 + 资格 + 时间软分）→ 仅在已合格集合内做 IDF 感知 MMR → 最终顺序。
 * 返回全部候选（不截断）；调用方 slice / 按预算取前缀。默认 λ=0.35，poolSize=120。
 */
export function selectRecall(
  entries: readonly IndexEntry[],
  query: RecallQueryInput,
  now: UtcInstant,
  decay?: DecayPolicy,
  config?: MemoryConfig,
  options: SelectRecallOptions = {},
): RecallResult[] {
  return Array.from(iterateSelectRecall(entries, query, now, decay, config, options));
}
