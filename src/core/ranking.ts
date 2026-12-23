/**
 * 方案 B 的统一确定性召回排序（B2/B3/B6/B13）。
 *
 * 打分框架（每段查询文本独立计算，全库语料只读；2.6.0 R1–R9 修订）：
 * 1. 查询项 = 分词原子/二元组 + 语料标签短语（短语只在真实边界出现时建立，如「记忆插件」
 *    「OpenCode Go」「dsh-memory」；C++/C#/F#/R 等单字母/符号标签按原始形态显式匹配）。
 *    停用词不计权；指令/承接类填充词只给小权重；纯数字不入项；df=0 不入分母。
 *    R1：只有实词项命中才能给候选资格；组长组合/承接词与弱指令词只作有限排序贡献。
 * 2. 词权 = 候选池全库文档频率的平滑 IDF（BM25 风格，df=N 时仍为正数，保证小库与
 *    短查询可用）× 段权重 × 填充词权重。
 * 3. 每个查询项对一篇记忆分别计算标签命中等级（exact=1，prefix=tag_prefix/tag_exact）
 *    与摘要命中（仅当 R ≥ summary_gate_strength；摘要按文字种类拆词，中英紧邻可命中，
 *    拉丁整词≥3 字母，不把 debugging 当 bug）。覆盖率 = 命中词权 / 全部有效查询词权。
 * 4. 原始分 = (tag_exact × 标签覆盖率^0.51 + summaryScore) × (0.4 + R)；
 *    summaryScore = min(summary_cap, summary_per_word × (summary_cap/summary_per_word)
 *    × (摘要覆盖率^0.5 + 0.21 × 稀有词加成))，摘要槽位按解析后的配置动态计算；
 *    标签 exact（含短语 exact）时再用 exact_floor × min(1, 总覆盖率/0.2) 兜底。
 * 5. 资格 = 该段基准分 ≥ recall_threshold（时间系数之前判一次，时间降分后不再二次砍）。
 *    绝对分数仍沿用原有配置的量纲，recall_threshold / tag_exact / tag_prefix / tag_assoc /
 *    summary_per_word / summary_cap / summary_gate_strength / exact_floor / display_timezone
 *    均照常生效（tag_assoc 与旧实现一样暂无提供者，不产生 assoc 命中）。
 *
 * 当前消息与历史（R2 保守分层 + R8 归因）：
 * - 当前消息先由 continuation.ts 判定：剥离承接/礼貌/指代/程度/泛化动作词后没有具体内容
 *   → 纯承接：只返回历史各段独立合格的候选（按「历史分 × 角色权重」计分）；当前弱词/
 *   泛化动作的偶然命中一律不参赛，历史没有合格候选就返回空。
 * - 还有具体新主题 → 只返回当前段独立合格的候选；历史只能在当前合格候选之间按
 *   「历史分 × 权重」提序，绝不引入历史-only 旧话题；当前无合格就返回空。
 * - 资格仍在各段自身基准分上判定，段权重只影响顺序分。R8：历史加权分实际高于当前分时，
 *   score 与 match 都跟随实际贡献的历史通道；否则跟随当前通道。
 *
 * 时间提示（R6）：仅看当前消息原文；多个不连续时间窗按真实并集判定（空档日按窗外 ×0.85），
 * 用「到/至/…」连接的是连续区间；「最近0天」按当天窗口。
 *
 * rankRecallDetails 暴露与 rankRecall 同序同分的来源/通道/基准分拆解（记录当前基础分、
 * 历史加权分、实际采用来源），供有目的的两段式召回等上层复用，不改变 RecallResult 形状。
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
import { classifyContinuation, hasContinuationMarker, isContinuationOnly, isGenericActionOnly } from './continuation.ts';
import type { ContinuationClassification, ContinuationKind } from './continuation.ts';
import { iterateDiversifyRecall } from './retrieval.ts';
import { countSummaryWordHits, findTagPhraseSpans, parseTimeHint, splitSummaryWords } from './text-match.ts';
import type { TimeHint } from './text-match.ts';
import { normalizePhrase, phraseAtoms, tokenize, tokenizeSource } from './tokenize.ts';

export { classifyContinuation, hasContinuationMarker, isContinuationOnly, isGenericActionOnly };
export type { ContinuationClassification, ContinuationKind };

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

const DIGIT_ONLY = /^\p{N}+$/u;
const HAN = /\p{Script=Han}/u;
const HAN_RUN = /\p{Script=Han}+/gu;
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
  /** 原始标签（小写去首尾空白），供 C++/C#/F#/R 等符号/单字母标签做显式精确匹配。 */
  readonly rawTagKeys: readonly string[];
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

/**
 * 归一化后只剩一个非 CJK 字母的标签（C++ / C# / F# / R ...）：
 * 归一化会把 C++ 与 C# 都折叠成 c，因此这类标签不走普通归一化通道，
 * 改用原文受控边界匹配（与 collectTagVocabulary / analyzeSegment 配合）。
 */
function isExplicitShortTag(normalized: string): boolean {
  if (normalized === '' || HAN.test(normalized))
    return false;
  return [...normalized].length === 1 && LETTER.test(normalized);
}

function prepareEntries(entries: readonly IndexEntry[], now: UtcInstant, decay: DecayPolicy): PreparedEntry[] {
  return entries.map((entry) => {
    const tags = Array.isArray(entry.tags) ? entry.tags : [];
    const tagKeys = [...new Set(tags
      .filter((tag): tag is string => typeof tag === 'string')
      .map(tag => normalizePhrase(tag))
      .filter(key => key !== '' && !isExplicitShortTag(key)))];
    const rawTagKeys = [...new Set(tags
      .filter((tag): tag is string => typeof tag === 'string')
      .map(tag => tag.trim().toLowerCase())
      .filter(key => key !== ''))];
    const summary = typeof entry.summary === 'string' ? entry.summary : '';
    const summaryLower = summary.toLowerCase();
    const summaryRuns = new Set<string>();
    // 与 countSummaryWordHits 同源：按文字种类拆段，拉丁/数字整词不吞并相邻汉字，
    // 中英紧邻（“今天修复bug后重新发布”“已安装dsh-memory插件”）都能拿到英文 run。
    for (const word of splitSummaryWords(summaryLower))
      summaryRuns.add(word);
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
      rawTagKeys,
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
      if (normalized !== '' && !isExplicitShortTag(normalized))
        vocabulary.push({ rawLower, normalized });
    }
  }
  return vocabulary;
}

/** 语料里可作为「显式短标签」精确匹配的原始标签（小写原形，保留 ++ / # 等符号）。 */
function collectExplicitTagVocabulary(prepared: readonly PreparedEntry[]): string[] {
  const seen = new Set<string>();
  for (const doc of prepared) {
    for (const rawTagKey of doc.rawTagKeys) {
      if (isExplicitShortTag(normalizePhrase(rawTagKey)))
        seen.add(rawTagKey);
    }
  }
  return [...seen];
}

/** 显式短标签两侧必须是词边界：不能紧贴拉丁字母、数字或 ++/# 符号（CJK 紧邻算边界）。 */
const EXPLICIT_TAG_NEIGHBOR = /[\p{Script=Latin}\p{N}+#]/u;

function findExplicitTagSpans(textLower: string, rawTagKey: string): { readonly start: number; readonly end: number }[] {
  const spans: { readonly start: number; readonly end: number }[] = [];
  if (rawTagKey === '')
    return spans;
  let from = 0;
  while (from <= textLower.length - rawTagKey.length) {
    const at = textLower.indexOf(rawTagKey, from);
    if (at < 0)
      break;
    const end = at + rawTagKey.length;
    const before = at > 0 ? textLower[at - 1] : undefined;
    const after = end < textLower.length ? textLower[end] : undefined;
    if ((before === undefined || !EXPLICIT_TAG_NEIGHBOR.test(before))
      && (after === undefined || !EXPLICIT_TAG_NEIGHBOR.test(after))) {
      spans.push({ start: at, end });
    }
    from = at + 1;
  }
  return spans;
}

function analyzeSegment(
  text: string | undefined,
  tokensOverride: readonly string[] | undefined,
  vocabulary: readonly TagPhrase[],
  explicitTags: readonly string[],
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
  const tokenDrafts: {
    readonly token: string;
    readonly cjk: boolean;
    readonly han: number;
    readonly chars: readonly string[];
    readonly summaryEligible: boolean;
    readonly baseWeak: boolean;
    readonly genericOnly: boolean;
  }[] = [];
  // 只有带承接提示/弱指令的句子（「继续排查支付回调丢单」「检查…」）才把泛化动作词降为弱词；
  // 普通查询（「灰度 发布 回滚」「灰度发布」）的原有打分口径完全不变（保持 R7/R8 既有分数）。
  const softenGenericActions = hasContinuationMarker(text ?? '');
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
    // 弱词不只认单字面的 WEAK_TERMS：中文连续串 tokenize 还会产出整段组合词
    // （如「继续检查」「继续排查这个问题」），按同一保守承接口径判定，避免组合写法
    // 绕过弱词资格门；「发布」「修复」这类单独泛化动作词仍算实词（保持既有查询可用）。
    const baseWeak = WEAK_TERMS.has(token) || isContinuationOnly([token]);
    const genericOnly = !baseWeak && isGenericActionOnly(token);
    tokenDrafts.push({ token, cjk, han, chars, summaryEligible, baseWeak, genericOnly });
  }
  for (const draft of tokenDrafts) {
    const { token, cjk, han, chars, summaryEligible } = draft;
    const weakTerm = draft.baseWeak || (draft.genericOnly && softenGenericActions);
    const term: TokenTerm = {
      kind: 'token',
      text: token,
      weak: weakTerm ? WEAK_TERM_WEIGHT : 1,
      summaryEligible,
      longSummary: cjk && summaryEligible && !(han === 2 && chars.length === 2),
    };
    tokenTerms.push(term);
  }
  const rawText = text ?? '';
  const rawLowerText = rawText.toLowerCase();
  // C++ / C# / F# / R 这类归一化后只剩单个字母的标签：只有查询原文里按词边界显式
  // 写出该原始标签时才生成查询项（保留 ++ / # 区分，单字母碎片不会泛化成普通查询词）。
  if (rawLowerText !== '' && explicitTags.length > 0) {
    for (const rawTagKey of explicitTags) {
      if (tokenSeen.has(rawTagKey))
        continue;
      if (findExplicitTagSpans(rawLowerText, rawTagKey).length === 0)
        continue;
      tokenSeen.add(rawTagKey);
      tokenTerms.push({
        kind: 'token',
        text: rawTagKey,
        weak: 1,
        summaryEligible: false,
        longSummary: false,
      });
    }
  }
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
      .map(tag => ({
        tag,
        // 与 matchTags/hasTagPhrase 同源的真实短语边界（连字符/下划线/空格等价，CJK 紧邻算边界；
        // dsh-memory-legacy / xdsh-memory / memory_recall_v2 / OpenCode GoPro / dsh-memoryx 不命中短标签）。
        spans: findTagPhraseSpans(rawText, tag.rawLower),
      }))
      .sort((left, right) => right.tag.rawLower.length - left.tag.rawLower.length || left.tag.rawLower.localeCompare(right.tag.rawLower));
    const phraseSeen = new Set<string>();
    const isCovered = (start: number, end: number): boolean =>
      covered.some(span => start >= span.start && end <= span.end);
    for (const { tag, spans: matchedSpans } of candidates) {
      const p = tag.normalized;
      if (phraseSeen.has(p))
        continue;
      const spans = matchedSpans.filter(span => !isCovered(span.start, span.end)
        && !matchedSpans.some(other => other !== span && other.start <= span.start && other.end >= span.end && (other.start !== span.start || other.end !== span.end)));
      if (spans.length === 0)
        continue;
      phraseSeen.add(p);
      for (const span of spans)
        covered.push(span);
      const summaryCandidates = [...new Set([p, tag.rawLower, phraseAtoms(tag.rawLower).join(' ')])].filter(item => item !== '');
      terms.push({ kind: 'phrase', weak: 1, normalized: p, summaryCandidates });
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
    // 显式短标签（C++ / C# / F# / R）：只按原始标签 key 精确匹配，不参与前缀与摘要泛化。
    for (const rawTagKey of doc.rawTagKeys) {
      const rawIndex = tokenIndex.get(rawTagKey);
      if (rawIndex === undefined)
        continue;
      const term = terms[rawIndex] as TokenTerm;
      if (term.kind !== 'token' || term.summaryEligible)
        continue; // 只接受显式短标签项（不是普通可摘要/模糊词）
      dfSeen.add(rawIndex);
      flagsFor(rawIndex).exact = true;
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
  // 摘要槽位按解析后的配置动态计算：满覆盖时 summary_per_word × slots = summary_cap。
  // 默认 summary_cap=2 / summary_per_word=0.6 仍是 3.333…，与旧默认分完全一致；
  // 调大 summary_cap 或单独调大 summary_per_word 时都随当前配置生效、仍受 summary_cap 封顶。
  const summaryCreditSlots = config.summary_per_word > 0
    ? config.summary_cap / config.summary_per_word
    : 0;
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
    let contentMatched = false;
    for (const record of docRecords) {
      const weight = importance[record.index] ?? 0;
      if (weight <= 0)
        continue;
      // 实词项（weak===1）才能给候选资格；弱词/承接词只作有限排序贡献（weight 已 ×0.15）。
      const isContent = (terms[record.index] as SegmentTerm).weak >= 1;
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
        if (isContent && (df[record.index] ?? 0) <= rareDf && idfMax > 0) {
          const ratio = (idfValues[record.index] ?? 0) / idfMax;
          if (ratio > maxRareSummary)
            maxRareSummary = ratio;
        }
      }
      if (record.exact || record.prefix || summaryHit) {
        hitWeighted += weight;
        if (isContent)
          contentMatched = true;
      }
    }
    // R1 资格门：只有弱词命中（没有任一段实词查询项命中）一律不合格，不产生 hit。
    if (!contentMatched)
      continue;
    const tagCoverage = tagWeighted / queryMass;
    const summaryCoverage = summaryWeighted / queryMass;
    const hitCoverage = hitWeighted / queryMass;
    const tagScore = config.tag_exact * Math.pow(tagCoverage, TAG_EXPONENT);
    // 摘要通道：满覆盖拿满 summary_cap；summary_per_word 控制单位摘要权重（等价 ~cap/per_word 个满额词槽）。
    const summaryScore = Math.min(
      config.summary_cap,
      config.summary_per_word * summaryCreditSlots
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
  if (hint.windows !== undefined && hint.windows.length > 0) {
    // 多个不连续时间窗按真实并集判定：位于首尾包络之间的空档日不算窗内。
    return hint.windows.some((window) => {
      const since = Date.parse(window.since);
      const until = Date.parse(window.until);
      return Number.isFinite(since) && Number.isFinite(until) && createdMs >= since && createdMs <= until;
    });
  }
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

/** 最终得分实际来自哪一段：当前段，还是历史段加权提分（R8 归因）。 */
export type RecallScoreSource = 'current' | 'history';

/** 单条最终排序结果的来源/通道拆解（供后续有目的的两段式召回复用，不改变 RecallResult 形状）。 */
export interface RecallRankDetail {
  readonly result: RecallResult;
  readonly source: RecallScoreSource;
  /** 与 result.match 相同，即实际贡献最终得分的通道。 */
  readonly match: MatchKind;
  /** 最终采用的基准分（time 软因子之前）；历史来源时为历史分 × 角色权重。 */
  readonly base: number;
  readonly currentBase: number | null;
  readonly historyBase: number | null;
}

interface RankOutcome {
  readonly index: number;
  readonly base: number;
  readonly match: MatchKind;
  readonly source: RecallScoreSource;
  readonly currentBase: number | null;
  readonly historyBase: number | null;
}

function rankRecallOutcomes(
  entries: readonly IndexEntry[],
  query: RecallQueryInput,
  now: UtcInstant,
  decay: DecayPolicy | undefined,
  config: MemoryConfig | undefined,
): { readonly prepared: readonly PreparedEntry[]; readonly hint: TimeHint | null; readonly outcomes: readonly RankOutcome[] } {
  const resolved = config ?? DEFAULT_CONFIG;
  if (!Array.isArray(entries) || entries.length === 0)
    return { prepared: [], hint: null, outcomes: [] };
  const policy = decay ?? createDecayPolicy(resolved);
  const parsed = normalizeQuery(query);
  if (parsed.current.length === 0 && parsed.history.length === 0)
    return { prepared: [], hint: null, outcomes: [] };
  const prepared = prepareEntries(entries, now, policy);
  const vocabulary = collectTagVocabulary(prepared);
  const explicitTags = collectExplicitTagVocabulary(prepared);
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
    const terms = analyzeSegment(text, undefined, vocabulary, explicitTags);
    const hits = scoreSegment(prepared, terms, resolved);
    for (const [index, hit] of hits) {
      const previous = currentBase.get(index);
      if (hit.base >= threshold)
        currentQualified.add(index);
      if (previous === undefined || hit.base > previous.base)
        currentBase.set(index, hit);
    }
  }
  const historyBoost = new Map<number, QualifiedHit>();
  const historyQualified = new Map<number, QualifiedHit>();
  for (const item of parsed.history) {
    const terms = analyzeSegment(item.text, undefined, vocabulary, explicitTags);
    const hits = scoreSegment(prepared, terms, resolved);
    for (const [index, hit] of hits) {
      const weighted = hit.base * item.weight;
      const boosted = historyBoost.get(index);
      if (boosted === undefined || weighted > boosted.base)
        historyBoost.set(index, { base: weighted, match: hit.match });
      if (hit.base >= threshold) {
        const qualified = historyQualified.get(index);
        if (qualified === undefined || weighted > qualified.base)
          historyQualified.set(index, { base: weighted, match: hit.match });
      }
    }
  }

  // R2 保守分层：先判定当前消息是否只是纯承接。
  // - 纯承接：只返回历史上独立合格的候选（按角色权重计分）；当前弱词/填充词的偶然命中
  //   不再截胡，历史也没有合格候选就返回空。
  // - 新主题：只返回当前段独立合格的候选（历史最多在这些候选之间调序）；当前没有合格
  //   候选就返回空，绝不拿旧话题兜底。
  const continuation = isContinuationOnly(parsed.current);
  const outcomes: RankOutcome[] = [];
  if (continuation) {
    for (const [index, qualified] of historyQualified) {
      outcomes.push({
        index,
        base: qualified.base,
        match: qualified.match,
        source: 'history',
        currentBase: currentBase.get(index)?.base ?? null,
        historyBase: qualified.base,
      });
    }
  }
  else if (currentQualified.size > 0) {
    for (const index of currentQualified) {
      const currentHit = currentBase.get(index)!;
      const boosted = historyBoost.get(index);
      const useHistory = boosted !== undefined && boosted.base > currentHit.base;
      outcomes.push({
        index,
        base: useHistory ? boosted.base : currentHit.base,
        // R8：历史加权分实际提分（高于当前分）时，match 归因跟随实际贡献通道；
        // 得分与排序口径保持与旧实现一致（仍是 max(当前分, 历史加权分)）。
        match: useHistory ? boosted.match : currentHit.match,
        source: useHistory ? 'history' : 'current',
        currentBase: currentHit.base,
        historyBase: boosted?.base ?? null,
      });
    }
  }
  return { prepared, hint, outcomes };
}

function materializeDetails(
  prepared: readonly PreparedEntry[],
  outcomes: readonly RankOutcome[],
  hint: TimeHint | null,
): RecallRankDetail[] {
  const details: RecallRankDetail[] = outcomes.map((outcome) => {
    const doc = prepared[outcome.index]!;
    const result = toResult(doc, outcome.base, outcome.match, hint);
    return {
      result,
      source: outcome.source,
      match: outcome.match,
      base: outcome.base,
      currentBase: outcome.currentBase,
      historyBase: outcome.historyBase,
    };
  });
  details.sort((left, right) => right.result.score - left.result.score || left.result.id.localeCompare(right.result.id));
  return details;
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
  const { prepared, hint, outcomes } = rankRecallOutcomes(entries, query, now, decay, config);
  return materializeDetails(prepared, outcomes, hint).map(detail => detail.result);
}

/**
 * 带来源/通道归因的排序入口：返回形状与 rankRecall 同序同分，额外附上每条结果实际
 * 由当前段还是历史段提分、match 通道及基准分/历史加权分，供有目的的两段式召回复用。
 */
export function rankRecallDetails(
  entries: readonly IndexEntry[],
  query: RecallQueryInput,
  now: UtcInstant,
  decay?: DecayPolicy,
  config?: MemoryConfig,
): readonly RecallRankDetail[] {
  const { prepared, hint, outcomes } = rankRecallOutcomes(entries, query, now, decay, config);
  return materializeDetails(prepared, outcomes, hint);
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
  // R5：过滤/复制 tokens 之前先保住 tokenize() 的原文 WeakMap 关联（R3 短语边界与时间提示
  // 都依赖原文）；手动过滤/拷贝后的无原文数组 undefined，安全降级到 tokens-only 规则。
  const rawTokens: readonly string[] = Array.isArray(tokens) ? tokens : [];
  const explicitText = options.text !== undefined && options.text.trim() !== '' ? options.text : undefined;
  const sourceText = explicitText ?? tokenizeSource(rawTokens);
  const tokenList = rawTokens.filter((token): token is string => typeof token === 'string');
  if (tokenList.length === 0)
    return [];
  const prepared = prepareEntries(entries, now, policy);
  const hasSourceText = sourceText !== undefined && sourceText.trim() !== '';
  const vocabulary = hasSourceText ? collectTagVocabulary(prepared) : [];
  const explicitTags = hasSourceText ? collectExplicitTagVocabulary(prepared) : [];
  const terms = analyzeSegment(sourceText, tokenList, vocabulary, explicitTags);
  const hits = scoreSegment(prepared, terms, resolved);
  const hint = parseTimeHint(tokenList, now, resolved.display_timezone, sourceText);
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
