/**
 * 确定性查询分词。
 *
 * 中文没有空格，整段按标点切开后无法与两字标签匹配，所以对 **连续 CJK 字符**
 * 额外生成 2-gram；拉丁/数字按完整词保留。2-gram 不跨文字边界（"存在bug" 只产生
 * "存在" 与 "bug"，不再产生 "在b" / "bu" / "ug"）。
 *
 * 输出顺序：先按原文顺序列出原子词（连续 CJK 段、拉丁/数字整词），再追加 CJK
 * 2-gram。这样 `matchTags` 等消费方既可以直接比较单个词，也可以把原子词序列
 * 当作短语来识别 `dsh-memory` / `OpenCode Go` 这类多词标签。
 *
 * 时间词（今天/昨天/上周/最近…）不作为普通 2-gram 进入 tokens：时间窗由
 * `parseTimeHint` 单独解析；否则 tokens-only 的调用方无法区分「最近 30 天」与
 * 「最近记住」这种引用文案。查询本身恰好是完整时间词时，整段原子词仍会保留。
 */
const CJK = /\p{Script=Han}/u;
const ALNUM_RUN = /[\p{L}\p{N}]+/gu;

/** 会被整词时间解析消费的词；不作为 CJK 2-gram 参与普通文本匹配。 */
export const TIME_HINT_BIGRAMS: ReadonlySet<string> = new Set([
  '前天', '昨天', '今天', '本周', '这周', '上周', '上月', '本月', '最近',
]);

/** 由 tokenize() 产出的数组 → 原始查询文本（弱引用，不阻止回收、不改数组形状）。 */
const sourceByTokens = new WeakMap<readonly string[], string>();

export function isCjkText(text: string): boolean {
  return CJK.test(text);
}

/**
 * 把一段连续字母数字按文字种类拆成 run：连续 CJK 为一个 run，其余（拉丁/数字）
 * 为一个 run。例："使用dsh-memory插件" → ["使用", "dsh", "memory", "插件"]。
 * 仅处理已经按标点/空白切好的 segment；分隔符本身不保留。
 */
export function splitScriptRuns(segment: string): string[] {
  const runs: string[] = [];
  let current = '';
  let currentCjk: boolean | null = null;
  for (const char of segment) {
    const cjk = CJK.test(char);
    if (current === '') {
      current = char;
      currentCjk = cjk;
      continue;
    }
    if (cjk === currentCjk) {
      current += char;
    }
    else {
      runs.push(current);
      current = char;
      currentCjk = cjk;
    }
  }
  if (current !== '')
    runs.push(current);
  return runs;
}

/**
 * 查询 → 原子词 + 连续 CJK 2-gram（小写去重）。
 * 返回的数组同时作为 WeakMap 键，`tokenizeSource()` 可还原原文供时间/短语解析。
 */
export function tokenize(query: string): string[] {
  const atoms: string[] = [];
  const grams: string[] = [];
  const atomSeen = new Set<string>();
  const gramSeen = new Set<string>();
  const add = (list: string[], seen: Set<string>, token: string): void => {
    if (token === '' || seen.has(token) || atomSeen.has(token))
      return;
    seen.add(token);
    list.push(token);
  };
  if (typeof query === 'string' && query !== '') {
    const lowered = query.toLowerCase();
    for (const match of lowered.matchAll(ALNUM_RUN)) {
      for (const run of splitScriptRuns(match[0])) {
        add(atoms, atomSeen, run);
        if (!CJK.test(run))
          continue;
        const chars = [...run];
        for (let index = 0; index + 1 < chars.length; index += 1) {
          const gram = `${chars[index] as string}${chars[index + 1] as string}`;
          if (TIME_HINT_BIGRAMS.has(gram))
            continue;
          if (!atomSeen.has(gram) && !gramSeen.has(gram)) {
            gramSeen.add(gram);
            grams.push(gram);
          }
        }
      }
    }
  }
  const result = [...atoms, ...grams];
  sourceByTokens.set(result, typeof query === 'string' ? query : '');
  return result;
}

/** tokens 由 tokenize() 原样生成时取回原始查询文本；拷贝/序列化后的数组返回 undefined。 */
export function tokenizeSource(tokens: readonly string[]): string | undefined {
  return Array.isArray(tokens) ? sourceByTokens.get(tokens) : undefined;
}

/** 短语归一化：小写去首尾空白，非字母数字折叠为单个 '-'；用于标签/短语比较。 */
export function normalizePhrase(text: string): string {
  if (typeof text !== 'string')
    return '';
  return text.trim().toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join('-');
}

/** 短语 → 原子序列（与 normalizePhrase 同口径，空段丢弃）。 */
export function phraseAtoms(text: string): string[] {
  if (typeof text !== 'string')
    return [];
  return text.trim().toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}
