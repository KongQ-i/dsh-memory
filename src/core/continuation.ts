/**
 * 保守分层的续聊/新主题判定（R1 + R2）。
 *
 * 目的：区分「纯承接」（没有新的具体主题，应优先沿用上一轮历史主题）与
 * 「新主题查询」（只要还剩任何具体内容，哪怕库里查不到，也只查当前主题，
 * 不回退历史）。判定完全确定性、只做文本剥离，不读语料、不依赖配置。
 *
 * 分层剥离：
 * 1. 标点/空白/符号（按脚本 run 切开）；
 * 2. 承接提示词（继续/接着/下一步/开始/好的/再来/按计划…）、弱指令词（检查/查看/说明…）、
 *    礼貌前后缀、代词指代/泛化名词、程度副词/助词、时间填充词，以及泛化动作词
 *    （做/看/查/排查/修复/优化/处理/推进/执行/完成/研究/改/写/发布…）。
 * 3. 关键保守约束：泛化动作词单独出现（如查询「发布」「修复」）不算承接——必须同时
 *    出现承接提示词或弱指令词（如「继续发布」「继续修复」「继续排查」）才归为纯承接；
 *    否则保留为具体内容按新主题查询。只含纯礼貌语（谢谢/请/你）也不触发历史回退。
 *
 * 任何不在填充词表里的剩余内容（领域实词、英文技术词、数字…）都视为具体新主题，
 * 保留为 residue，绝不因为句首是「继续」就拉出旧话题。
 */
import { isCjkText, splitScriptRuns } from './tokenize.ts';

export type ContinuationKind = 'continuation' | 'topical';

export interface ContinuationClassification {
  readonly kind: ContinuationKind;
  /** 剥离填充词后剩下的具体内容；纯承接为空串。 */
  readonly residue: string;
}

/** 承接/确认/计划提示词：出现任一即可把纯泛化动作归为承接。 */
const CJK_CUE_WORDS: readonly string[] = [
  '继续推进', '继续完成', '继续处理', '继续执行', '继续一下', '继续做', '继续来', '继续吧',
  '接着做', '接着来', '接着吧', '再来一次', '再来一遍', '按原计划', '按计划', '照着做', '照做',
  '按这个来', '按上面的来', '按前面的来', '按这个', '按上面', '按前面', '下一步', '接下来',
  '然后呢', '然后', '开始吧', '来吧', '做吧', '好的', '好吧', '好嘞', '可以', '行吧', '走起',
  '动手', '继续', '接着', '往下', '开始', '再来',
];

/** 弱指令/承接动作词：单独出现时视为对上下文发指令（检查/查看/说明/帮我…）。 */
const CJK_WEAK_WORDS: readonly string[] = [
  '检查', '查看', '分析', '说明', '解释', '告诉', '列出', '查找', '搜索', '查询',
  '帮我', '帮忙', '看看', '试试看', '试试',
];

/** 泛化动作词：只有在承接提示词/弱指令词同时出现时才剥成纯承接，单独出现仍按主题查询。 */
const CJK_GENERIC_ACTION_WORDS: readonly string[] = [
  '排查', '修复', '优化', '处理', '推进', '执行', '完成', '研究', '实现', '测试', '发布',
  '调整', '更新', '修改', '梳理', '整理', '验证', '确认', '完善', '补充',
  '做', '弄', '搞', '干', '来', '看', '查', '改', '修', '写', '跑', '试',
];

/** 上下文指代/泛化名词/程度副词/时间填充：本身不承载新主题。 */
const CJK_CONTEXT_WORDS: readonly string[] = [
  '这个问题', '那个问题', '这件事', '那件事', '这个事情', '那个事情', '这些东西', '那些东西',
  '这个', '那个', '这些', '那些', '这里', '那里', '这样', '那样', '这么', '那么', '如此',
  '同样', '一样', '之前', '以前', '刚才', '上面', '前面', '原来', '本来', '现在', '目前',
  '问题', '事情', '工作', '计划', '进度', '步骤', '内容', '东西', '部分', '地方', '方面',
  '今天', '昨天', '前天', '本周', '这周', '上周', '本月', '这个月', '上个月', '最近', '这次', '这回',
  '好好', '稍微', '赶紧', '尽快', '立刻', '马上', '先', '再', '又', '也', '就', '都', '还', '更',
  '多', '认真', '仔细', '全面', '系统', '重新', '从头', '一下下', '一下', '一点',
];

/** 礼貌/人称前后缀：可随承接提示词一起剥掉；单独出现不触发历史回退。 */
const CJK_POLITE_WORDS: readonly string[] = [
  '麻烦你', '麻烦', '谢谢你', '谢谢', '多谢', '感谢', '拜托', '劳驾', '辛苦了', '辛苦',
  '请帮我', '帮我们', '请您', '请', '你', '您', '我们', '我', '帮',
];

/** 助词/介词/语气词。 */
const CJK_PARTICLE_WORDS: readonly string[] = [
  '的', '了', '着', '过', '吧', '呢', '啊', '呀', '哦', '嗯', '吗', '嘛', '啦', '呗', '咯', '哟',
  '好', '行', '是', '对', '把', '将', '给', '让', '按', '照', '依',
];

type FillerType = 'cue' | 'weak' | 'generic' | 'context' | 'polite' | 'particle';

const CJK_FILLER_TYPE = new Map<string, FillerType>();
const register = (words: readonly string[], type: FillerType): void => {
  for (const word of words) {
    if (!CJK_FILLER_TYPE.has(word))
      CJK_FILLER_TYPE.set(word, type);
  }
};
// 先注册优先级高的类别：同一词若跨类按 cue > weak > generic > context > polite > particle。
register(CJK_CUE_WORDS, 'cue');
register(CJK_WEAK_WORDS, 'weak');
register(CJK_GENERIC_ACTION_WORDS, 'generic');
register(CJK_CONTEXT_WORDS, 'context');
register(CJK_POLITE_WORDS, 'polite');
register(CJK_PARTICLE_WORDS, 'particle');
const CJK_STRIP_ORDER: readonly string[] = [...CJK_FILLER_TYPE.keys()]
  .sort((left, right) => right.length - left.length || left.localeCompare(right));

/** 英文承接词（整词匹配）：出现任一即可与纯礼貌/中性词组成承接。 */
const ENGLISH_CUE_WORDS: ReadonlySet<string> = new Set([
  'continue', 'continues', 'continuing', 'continued', 'go', 'going', 'on', 'onward', 'keep',
  'keeping', 'proceed', 'carry', 'ahead', 'forward', 'further', 'move', 'moving', 'resume',
  'next', 'start', 'starting', 'ok', 'okay', 'sure', 'yes', 'yeah', 'alright', 'right',
  'again', 'more',
]);

/** 英文礼貌/中性填充词：只在已有英文承接词时可随同剥掉（如 continue the work / please continue）。 */
const ENGLISH_NEUTRAL_WORDS: ReadonlySet<string> = new Set([
  'please', 'pls', 'thanks', 'thank', 'you', 'step', 'steps', 'just', 'now', 'then', 'do',
  'doing', 'it', 'that', 'this', 'the', 'a', 'an', 'work', 'task', 'tasks', 'thing', 'things',
  'stuff', 'all', 'good', 'great', 'fine', 'well', 'one', 'time', 'up',
]);

const ALNUM_RUN = /[\p{L}\p{N}]+/gu;

interface StripState {
  sawCue: boolean;
  sawWeak: boolean;
  sawGeneric: boolean;
  sawContext: boolean;
  sawPolite: boolean;
  readonly genericParts: string[];
  readonly neutralEnglish: string[];
}

/** 从开头贪心剥离中文填充词；遇到不在表内的内容立即停止并原样保留剩余串。 */
function stripCjkFiller(run: string, state: StripState): string {
  let rest = run;
  while (rest !== '') {
    let matched = false;
    for (const word of CJK_STRIP_ORDER) {
      if (!rest.startsWith(word))
        continue;
      const type = CJK_FILLER_TYPE.get(word);
      if (type === 'cue')
        state.sawCue = true;
      else if (type === 'weak')
        state.sawWeak = true;
      else if (type === 'generic') {
        state.sawGeneric = true;
        state.genericParts.push(word);
      }
      else if (type === 'context')
        state.sawContext = true;
      else
        state.sawPolite = true;
      rest = rest.slice(word.length);
      matched = true;
      break;
    }
    if (!matched)
      break;
  }
  return rest;
}

/**
 * 保守分层：把当前消息（单串或多段）拆成承接填充与剩余具体内容。
 * - 纯承接 → `{ kind: 'continuation', residue: '' }`；
 * - 只要还有任何具体内容（或单独出现的泛化动作/纯礼貌语）→ `{ kind: 'topical', residue }`。
 */
export function classifyContinuation(currentTexts: readonly string[]): ContinuationClassification {
  if (!Array.isArray(currentTexts) || currentTexts.length === 0)
    return { kind: 'continuation', residue: '' };
  const residueParts: string[] = [];
  const state: StripState = {
    sawCue: false,
    sawWeak: false,
    sawGeneric: false,
    sawContext: false,
    sawPolite: false,
    genericParts: [],
    neutralEnglish: [],
  };
  for (const raw of currentTexts) {
    if (typeof raw !== 'string' || raw.trim() === '')
      continue;
    const lowered = raw.toLowerCase();
    for (const match of lowered.matchAll(ALNUM_RUN)) {
      for (const run of splitScriptRuns(match[0])) {
        if (run === '')
          continue;
        if (isCjkText(run)) {
          const residue = stripCjkFiller(run, state);
          if (residue !== '')
            residueParts.push(residue);
        }
        else if (ENGLISH_CUE_WORDS.has(run)) {
          state.sawCue = true;
        }
        else if (ENGLISH_NEUTRAL_WORDS.has(run)) {
          state.neutralEnglish.push(run);
        }
        else {
          residueParts.push(run);
        }
      }
    }
  }
  if (residueParts.length > 0)
    return { kind: 'topical', residue: residueParts.join(' ') };
  if (state.sawCue || state.sawWeak)
    return { kind: 'continuation', residue: '' };
  if (state.sawGeneric)
    return { kind: 'topical', residue: state.genericParts.join(' ') };
  if (state.neutralEnglish.length > 0)
    return { kind: 'topical', residue: state.neutralEnglish.join(' ') };
  if (state.sawContext)
    return { kind: 'continuation', residue: '' };
  if (state.sawPolite)
    return { kind: 'topical', residue: 'polite' };
  return { kind: 'continuation', residue: '' };
}

/** 当前消息是否只是承接/填充（不含任何需要检索的新实词）。 */
export function isContinuationOnly(currentTexts: readonly string[]): boolean {
  return classifyContinuation(currentTexts).kind === 'continuation';
}

/**
 * 文本里是否出现承接提示词或弱指令词（继续/接着/下一步/检查/查看/帮我… 或英文 continue/go on 等）。
 * 排序层用它把「继续排查支付回调丢单」这类带承接动词的新主题里，泛化动作词（排查/修复/优化…）
 * 降为弱词贡献，只让剩余的具体新主题实词取得资格；普通查询「灰度 发布 回滚」「灰度发布」不受影响。
 */
export function hasContinuationMarker(text: string): boolean {
  if (typeof text !== 'string' || text.trim() === '')
    return false;
  const state: StripState = {
    sawCue: false,
    sawWeak: false,
    sawGeneric: false,
    sawContext: false,
    sawPolite: false,
    genericParts: [],
    neutralEnglish: [],
  };
  for (const match of text.toLowerCase().matchAll(ALNUM_RUN)) {
    for (const run of splitScriptRuns(match[0])) {
      if (run === '')
        continue;
      if (isCjkText(run))
        stripCjkFiller(run, state);
      else if (ENGLISH_CUE_WORDS.has(run))
        state.sawCue = true;
    }
  }
  return state.sawCue || state.sawWeak;
}

/**
 * 该 token 是否完全由泛化动作词组成（如「排查」「修复」「优化」「发布」「处理」），
 * 且不含承接提示词/弱指令词。排序层用它决定：当同一段查询里还有其它具体实词时，
 * 这些泛化动作词只作弱词贡献，不能单独给候选资格；单独查询「发布」仍算主题词。
 */
export function isGenericActionOnly(text: string): boolean {
  if (typeof text !== 'string')
    return false;
  const lowered = text.trim().toLowerCase();
  if (lowered === '')
    return false;
  const state: StripState = {
    sawCue: false,
    sawWeak: false,
    sawGeneric: false,
    sawContext: false,
    sawPolite: false,
    genericParts: [],
    neutralEnglish: [],
  };
  let sawRun = false;
  for (const match of lowered.matchAll(ALNUM_RUN)) {
    for (const run of splitScriptRuns(match[0])) {
      if (run === '')
        continue;
      if (!isCjkText(run))
        return false;
      sawRun = true;
      if (stripCjkFiller(run, state) !== '')
        return false;
    }
  }
  return sawRun && state.sawGeneric && !state.sawCue && !state.sawWeak;
}
