/** 一个连续的闭区间时间窗（ISO 字符串）。 */
export interface TimeWindowRange {
    readonly since: string;
    readonly until: string;
}
export interface TimeHint {
    readonly label: string;
    /** 所有窗口的并集包络（最小 since / 最大 until）；取真实并集判定时优先看 windows。 */
    readonly since: string;
    readonly until: string;
    /**
     * 多窗且互不连续时的真实并集（合并重叠后按时间排序）；「上周到今天」这类连接区间
     * 语义上是连续范围，不设置该字段，直接按 since/until 包络判定。
     */
    readonly windows?: readonly TimeWindowRange[];
}
export declare function normalizeToken(token: string): string;
/**
 * 解析时间提示。
 * @param tokens 查询词；由 `tokenize()` 原样产出时，即使不传 `text` 也能通过 WeakMap 取回原文按原文规则解析。
 * @param now 当前时刻（Date 或 ISO 字符串）。
 * @param timeZone IANA 时区，默认 `DEFAULT_CONFIG.display_timezone`（Asia/Shanghai），不看宿主本地时区。
 * @param text 原始查询文本（应当只含当前用户消息）；省略时回退 tokens-only 规则。
 */
export declare function parseTimeHint(tokens: readonly string[], now?: Date | string, timeZone?: string, text?: string): TimeHint | null;
/**
 * 标签短语在原文中的全部 exact 出现区间（与 matchTags/hasTagPhrase 同一边界规则）：
 * 标签原子序列在短语块内连续出现，且前后相邻 run 只能是块边界或 CJK 文字。
 * 排序层用它替代无边界 indexOf，避免更长标识符（dsh-memory-legacy / xdsh-memory /
 * memory_recall_v2 / OpenCode GoPro / dsh-memoryx）让较短标签拿 exact。
 */
export declare function findTagPhraseSpans(text: string, tag: string): {
    readonly start: number;
    readonly end: number;
}[];
/** 最强标签匹配：任一 exact 即 exact，否则任一 prefix 即 prefix。 */
export declare function matchTags(tags: readonly string[], tokens: readonly string[], text?: string): 'exact' | 'prefix' | null;
/**
 * 摘要按文字种类拆出的拉丁/数字整词（小写）：只含拉丁字母与数字的连续 run，
 * 与 countSummaryWordHits 的整词边界同一口径。例：
 * "今天修复bug后重新发布" → ["bug"]；"已安装dsh-memory插件" → ["dsh","memory"]。
 */
export declare function splitSummaryWords(summary: string): string[];
/**
 * 摘要里出现的不同查询词个数（大小写不敏感，重复词去重）：
 * - 含 CJK 的词按子串（至少 2 个 CJK 字符）；例如 "配置" 命中 "默认配置已调整"。
 * - 其余按完整词边界匹配，且至少 3 个字母；纯数字与 "bu"/"ug"/"2"/"0" 这类碎片不计。
 *   "bug" 命中 "修复 bug"，但不命中 "debugging"；"go" 不命中 "Google"。
 */
export declare function countSummaryWordHits(summary: string, tokens: readonly string[]): number;
