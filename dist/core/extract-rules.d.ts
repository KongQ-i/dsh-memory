export interface ExtractLimits {
    readonly maxCandidates: number;
    readonly minSummaryChars: number;
    readonly maxSummaryChars: number;
}
/**
 * 敏感内容判定模式（赋值式 / 形态式）：命中任一条就整条丢弃；每条意图见源码注释。
 *
 * 单一事实来源：直接复用 storage/scan.ts 的 DEFAULT_RULES——写入侧 assertClean、
 * 导入侧 containsSecret 与这里共用同一组正则，保证「提取放行」与「写入拒绝」口径一致。
 *
 * 判定口径是「赋值式 / 形态式」，不是裸子串。旧实现里的 `/token/i`、`/密码/`、`/secret/i`
 * 会把「我在用 token 计数做实验」「密码学这门课」「secret 这个词我常用来命名变量」
 * 这类正常偏好全部误杀（实测 5 条全丢）。所以现在只认三种形态，都要求
 * 「字段名 + 连接符 + 值」或「已知密钥形态」同时出现；正文里提到这些词本身不会命中。
 */
export declare const SENSITIVE_PATTERNS: readonly RegExp[];
export declare const DEFAULT_LIMITS: Readonly<ExtractLimits>;
/**
 * 把一段对话转成给抽取模型的提示词。
 * 只给「用户说了什么」和「确认过的决定」，不给工具调用细节——那些噪音太大。
 */
export declare function buildExtractPrompt(transcript: string): string;
/**
 * 从模型输出里抠出 JSON 数组；容忍 ```json 包裹、前后废话、`[注]`/`[完]` 这类方括号说明，
 * 以及多个候选数组片段。解析失败返回空数组，绝不抛错。
 */
export declare function parseExtractOutput(text: string): Record<string, unknown>[];
export interface ParsedExtractOutput {
    /** 是否找到了合法的 JSON 数组（`[]` 也算合法）。 */
    readonly ok: boolean;
    readonly items: Record<string, unknown>[];
}
/** 与 parseExtractOutput 同一套解析，但保留「合法空数组」和「什么都没解析出来」的区别。 */
export declare function parseExtractOutputStrict(text: string): ParsedExtractOutput;
export interface ExtractCandidate {
    readonly topic: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly confidence: '高' | '中';
    readonly reason: string;
}
/** 过滤：敏感、一次性、过短/过长、置信度过低。 */
export declare function filterCandidates(raw: readonly Record<string, unknown>[], limits?: ExtractLimits): ExtractCandidate[];
export interface ExistingMemory {
    readonly topic?: string;
    readonly summary?: string;
}
/**
 * 和正式库 / 待确认 inbox 去重（D1：以最新记忆为主，允许覆盖）。
 *
 * 口径与写入完全一致：先把 topic/summary 过 sanitizeWritableText 得到最终 key/value
 * （toRememberCandidate 写进正式库的就是这两个值），再用最终值比较：
 * - 同一最终 key（含归一化后相同的写法）：只有最终 value（摘要）也相同才算重复跳过；
 *   同 key 不同值必须放行，交给写入路径按「同 key 覆盖」更新成最新内容，
 *   否则自动提取永远学不到用户的新偏好。
 * - 不同 key：摘要包含关系（新的更长 / 旧的更长）仍视为重复，避免换个主题词重复记同一件事。
 */
export declare function dedupeAgainst(candidates: readonly ExtractCandidate[], existing: readonly ExistingMemory[]): ExtractCandidate[];
/**
 * 把落盘格式的保留序列改写成语义等价、不触发解析的写法。
 *
 * 自动提取与面板 inbox 都不经过 `parseCandidates`，直接进 `rememberCandidate`；
 * 一旦候选里带 `]` / ` ——` / ` | `，序列化才抛错，那一轮归档或那一条写入就废了。
 * 这里在入口就改写，保证写进去的一定是能落盘的文本。
 */
export declare function sanitizeWritableText(text: unknown): string;
export interface RememberCandidate {
    readonly key: string;
    readonly value: string;
    readonly reason: string;
    readonly tags: string[];
    readonly confidence: '高' | '中' | '低';
    readonly pin: boolean;
    readonly event_at: string | null;
}
/**
 * 把抽取候选转成正式库写入契约（`rememberCandidate` / `parseCandidates` 的字段）。
 * 正式库要求 3–6 个标签、单行文本、明确置信度；抽取结果不一定满足，这里补齐而不是放宽契约。
 */
export declare function toRememberCandidate(candidate: {
    readonly topic?: string;
    readonly summary?: string;
    readonly tags?: readonly string[];
    readonly confidence?: string;
    readonly reason?: string;
} | null | undefined): RememberCandidate;
/** 把对话消息拼成纯文本（只取用户与 assistant 的文本块）。 */
export declare function renderTranscript(messages: readonly Record<string, unknown>[], options?: {
    readonly maxChars?: number;
}): string;
