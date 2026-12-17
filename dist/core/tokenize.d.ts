/** 会被整词时间解析消费的词；不作为 CJK 2-gram 参与普通文本匹配。 */
export declare const TIME_HINT_BIGRAMS: ReadonlySet<string>;
export declare function isCjkText(text: string): boolean;
/**
 * 把一段连续字母数字按文字种类拆成 run：连续 CJK 为一个 run，其余（拉丁/数字）
 * 为一个 run。例："使用dsh-memory插件" → ["使用", "dsh", "memory", "插件"]。
 * 仅处理已经按标点/空白切好的 segment；分隔符本身不保留。
 */
export declare function splitScriptRuns(segment: string): string[];
/**
 * 查询 → 原子词 + 连续 CJK 2-gram（小写去重）。
 * 返回的数组同时作为 WeakMap 键，`tokenizeSource()` 可还原原文供时间/短语解析。
 */
export declare function tokenize(query: string): string[];
/** tokens 由 tokenize() 原样生成时取回原始查询文本；拷贝/序列化后的数组返回 undefined。 */
export declare function tokenizeSource(tokens: readonly string[]): string | undefined;
/** 短语归一化：小写去首尾空白，非字母数字折叠为单个 '-'；用于标签/短语比较。 */
export declare function normalizePhrase(text: string): string;
/** 短语 → 原子序列（与 normalizePhrase 同口径，空段丢弃）。 */
export declare function phraseAtoms(text: string): string[];
