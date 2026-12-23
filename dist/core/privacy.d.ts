/** 会话 id 的不可逆短哈希：面板/日志只展示这个值，不落原始 sessionId。 */
export declare function hashSessionId(sessionId: string): string;
/** 按 Unicode 码点截断，结果长度（码点数）不超过 maxChars；发生截断时末尾补 `…`。 */
export declare function clipChars(text: string, maxChars: number): string;
export declare function containsSensitive(text: string): boolean;
export declare function redactText(input: string, maxChars?: number): string;
/** 用于日志消息：折叠换行/连续空白，再脱敏截断。 */
export declare function sanitizeLogMessage(input: string, maxChars?: number): string;
/**
 * 查询预览：≤maxChars（默认 60）；敏感命中则整体返回占位，不留原文。
 */
export declare function sanitizePreview(raw: unknown, maxChars?: number): string;
/**
 * 结构化数据脱敏：丢弃正文/问题/密钥类字段，递归限制深度、键数与数组长度，
 * 字符串统一走 redactText。非有限数字/函数/符号直接丢弃或转为占位。
 */
export declare function sanitizeLogData(value: unknown, depth?: number, maxDepth?: number): unknown;
/** 错误文本脱敏截断：不把带绝对路径/密钥的完整堆栈写进遥测/日志。 */
export declare function sanitizeError(error: unknown, maxChars?: number): string;
