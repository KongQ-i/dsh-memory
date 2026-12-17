export interface TimeHint {
    readonly label: string;
    readonly since: string;
    readonly until: string;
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
/** 最强标签匹配：任一 exact 即 exact，否则任一 prefix 即 prefix。 */
export declare function matchTags(tags: readonly string[], tokens: readonly string[], text?: string): 'exact' | 'prefix' | null;
/**
 * 摘要里出现的不同查询词个数（大小写不敏感，重复词去重）：
 * - 含 CJK 的词按子串（至少 2 个 CJK 字符）；例如 "配置" 命中 "默认配置已调整"。
 * - 其余按完整词边界匹配，且至少 3 个字母；纯数字与 "bu"/"ug"/"2"/"0" 这类碎片不计。
 *   "bug" 命中 "修复 bug"，但不命中 "debugging"；"go" 不命中 "Google"。
 */
export declare function countSummaryWordHits(summary: string, tokens: readonly string[]): number;
