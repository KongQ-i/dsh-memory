/**
 * 自动提取的规则层：拼 prompt、解析模型输出、过滤候选、与现有库去重。
 *
 * 全部是纯函数——不碰文件、不调模型，方便单测。
 * 提取质量的下限在这里：宁可漏记，不可错记。
 */
import { DEFAULT_RULES } from '../storage/scan.ts';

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
export const SENSITIVE_PATTERNS: readonly RegExp[] = DEFAULT_RULES.map(rule => rule.pattern);

/** 一次性信息：路径、命令、时间戳这类，记了也没用。 */
const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /^[A-Za-z]:\\/,
  /^\/[a-z]+\//,
  /^\d{4}-\d{2}-\d{2}T/,
  /^npm (run|install)/,
  /^git (commit|push|pull)/,
];

export const DEFAULT_LIMITS: Readonly<ExtractLimits> = Object.freeze({
  maxCandidates: 5,
  minSummaryChars: 8,
  maxSummaryChars: 180,
});

/**
 * 把一段对话转成给抽取模型的提示词。
 * 只给「用户说了什么」和「确认过的决定」，不给工具调用细节——那些噪音太大。
 */
export function buildExtractPrompt(transcript: string): string {
  if (typeof transcript !== 'string' || transcript.trim().length === 0) {
    throw new TypeError('对话内容不能为空');
  }
  return [
    '你在帮用户整理长期记忆。阅读下面的对话，找出「值得长期记住」的内容。',
    '',
    '只记三类：',
    '1. 用户偏好：工作方式、决策习惯、命名习惯、禁忌',
    '2. 对话约定：回复格式、节奏、称呼',
    '3. 已确认的决定：双方明确同意的事实、参数、方案',
    '',
    '不要记：',
    '- 一次性的操作、临时路径、命令输出',
    '- 你自己的推测或建议（除非用户明确同意）',
    '- 敏感信息（密码、密钥、证件号）',
    '- 已经在对话里出现过但不重要的闲聊',
    '',
    '输出严格的 JSON 数组，不要任何解释文字。每项：',
    '{ "topic": "8字以内的主题", "summary": "一句话摘要，60字以内", "tags": ["3 到 6 个标签"], "confidence": "高|中|低", "reason": "为什么值得记" }',
    '没有值得记的内容就输出 []。最多 5 条。',
    '',
    '对话：',
    transcript,
  ].join('\n');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 找出文本里所有合法的 JSON 数组片段（含嵌套数组）。
 *
 * 从左到右扫描每个 `[`，按括号配对找到它对应的 `]`（跳过字符串里的括号与转义），
 * 配对结果或截断时的兜底尝试都交给 JSON.parse 判定；只有整个片段是合法数组才接受。
 * 这样 `[注]`、`[完]` 之类的说明文字、字符串里出现的方括号都不会干扰配对。
 * 返回每个合法数组过滤出纯对象后的列表（数组里的字符串/数字/null 不是候选）。
 */
function collectArrays(text: string): Record<string, unknown>[][] {
  const objectArrays: Record<string, unknown>[][] = [];
  const scanLimit = Math.min(text.length, 400_000);
  let parseAttempts = 0;
  const MAX_ATTEMPTS = 4_000;
  // 外层整段非法（如包着不完整的括号或多余逗号）时，仍然尝试里面每一层的数组，
  // 避免从最外层 `[` 起一直想解析到后面的合法数组而把真正的候选片段当作「嵌套候选」吞掉。
  for (let i = 0; i < scanLimit && parseAttempts < MAX_ATTEMPTS; i += 1) {
    if (text[i] !== '[') continue;
    // 深度第一次归零的位置就是这个 `[` 的配对 `]`：对 [[...],[...]] 外层配对到最外层 `]`，
    // 内层则配对到自己的 `]`，不会互相截断。
    let depth = 0;
    let inString = false;
    let escaped = false;
    let matchedEnd = -1;
    for (let p = i; p < scanLimit; p += 1) {
      const ch = text[p];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '[') depth += 1;
      else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          matchedEnd = p;
          break;
        }
      }
    }
    if (matchedEnd > i) {
      parseAttempts += 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text.slice(i, matchedEnd + 1));
      }
      catch {
        parsed = undefined;
      }
      if (Array.isArray(parsed)) {
        const objects: Record<string, unknown>[] = [];
        for (const item of parsed) {
          if (isPlainObject(item)) objects.push(item);
        }
        if (objects.length > 0) {
          objectArrays.push(objects);
          i = matchedEnd; // 整个外层数组已处理完，跳过内部
          continue;
        }
        // 外层整段合法但没有直接的对象元素（如 [[{...}],[{...}]] 的嵌套）：不当作结果，
        // 下一轮会从内部下一个 `[` 开始继续扫描（外层 for 的 i += 1 已前进）。
        continue;
      }
      // 配对出的整段不是合法 JSON（如配到的是被截断片段）：走下面的兜底。
    }
    // 后面的 `]` 不够配平（文本尾部截断）或配对出的整段不是合法 JSON：
    // 再拿后面的 `]` 逐段试几次兜底，容忍配对结果非法或说明片段里夹着孤立的 `[`。
    let tries = 0;
    const firstClose = text.indexOf(']', i);
    for (let end = firstClose > i ? firstClose : i + 1; end > i && end < scanLimit && tries < 8; end = text.indexOf(']', end + 1)) {
      tries += 1;
      parseAttempts += 1;
      try {
        const parsed: unknown = JSON.parse(text.slice(i, end + 1));
        if (Array.isArray(parsed)) {
          for (const item of parsed) { if (isPlainObject(item)) objectArrays.push([item]); }
          break;
        }
      }
      catch {
        // 继续试下一个 `]`
      }
    }
    // 没有配对也没有任何兜底成功：跳过这个孤立的 `[`，但它后面若紧跟括号要正常扫描；
    // 上面内循环已前进到下一个 `[` 之前，外层循环 +1 自然前进。
  }
  if (objectArrays.length === 0) {
    // 兜底：括号配对扫描因字符串未闭合等罕见情况失败时，只用有限次「JSON.parse 自己判定」试小片段，
    // 并按尝试次数设上限，避免畸形输入把主线程拖死。
    let fbAttempts = 0;
    for (let i = 0; i < scanLimit && fbAttempts < 64; i += 1) {
      if (text[i] !== '[') continue;
      for (let end = text.indexOf(']', i); end > i && end < scanLimit && fbAttempts < 64; end = text.indexOf(']', end + 1)) {
        fbAttempts += 1;
        parseAttempts += 1;
        try {
          const parsed: unknown = JSON.parse(text.slice(i, end + 1));
          if (Array.isArray(parsed)) {
            objectArrays.push(parsed.filter(isPlainObject));
            i = end;
            break;
          }
        }
        catch {
          // continue
        }
      }
    }
  }
  return objectArrays;
}

/**
 * 从模型输出里抠出 JSON 数组；容忍 ```json 包裹、前后废话、`[注]`/`[完]` 这类方括号说明，
 * 以及多个候选数组片段。解析失败返回空数组，绝不抛错。
 */
export function parseExtractOutput(text: string): Record<string, unknown>[] {
  return parseExtractOutputStrict(text).items;
}
export interface ParsedExtractOutput {
  /** 是否找到了合法的 JSON 数组（`[]` 也算合法）。 */
  readonly ok: boolean;
  readonly items: Record<string, unknown>[];
}

/** 与 parseExtractOutput 同一套解析，但保留「合法空数组」和「什么都没解析出来」的区别。 */
export function parseExtractOutputStrict(text: string): ParsedExtractOutput {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, items: [] };
  const fenced: string[] = [];
  for (const fence of text.matchAll(/```[ \t]*(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi)) fenced.push(fence[1] ?? '');
  const objectArrays: Record<string, unknown>[][] = [];
  for (const scope of [text, ...fenced]) {
    objectArrays.push(...collectArrays(scope));
  }
  if (objectArrays.length === 0) return { ok: false, items: [] };
  const score = (list: readonly Record<string, unknown>[]): number =>
    list.some(item => 'topic' in item || 'summary' in item) ? list.length + 2 : list.length;
  let best = objectArrays[0]!;
  for (let index = 1; index < objectArrays.length; index += 1) {
    const list = objectArrays[index]!;
    if (score(list) > score(best)) best = list;
  }
  // JSON 数组里可以有原始值（字符串/数字/null），这些不是候选对象，旧实现也一律过滤；
  // 只要找到了合法数组就算 ok，是否为空由 items 决定，调用方用 items.length 判断有无候选。
  return { ok: true, items: best };
}
function normalizeTopic(topic: string): string {
  return topic.trim().toLowerCase().replace(/\s+/g, '');
}

export interface ExtractCandidate {
  readonly topic: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly confidence: '高' | '中';
  readonly reason: string;
}

/** 过滤：敏感、一次性、过短/过长、置信度过低。 */
export function filterCandidates(
  raw: readonly Record<string, unknown>[],
  limits: ExtractLimits = DEFAULT_LIMITS,
): ExtractCandidate[] {
  const out: ExtractCandidate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const topic = typeof item.topic === 'string' ? item.topic.trim() : '';
    const summary = typeof item.summary === 'string' ? item.summary.trim() : '';
    if (!topic || !summary) continue;
    if (summary.length < limits.minSummaryChars) continue;
    const full = `${topic} ${summary}`;
    if (SENSITIVE_PATTERNS.some(re => re.test(full))) continue;
    if (TRANSIENT_PATTERNS.some(re => re.test(summary))) continue;
    if (item.confidence === '低') continue;
    // 写入时 key 会先经过 sanitizeWritableText（右方括号被替换等），
    // 批内判重也必须按最终 key，避免两条清洗后变成同一个 key 却都进入写入循环。
    const key = normalizeTopic(sanitizeWritableText(topic));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      topic,
      summary: summary.slice(0, limits.maxSummaryChars),
      tags: Array.isArray(item.tags) ? item.tags.filter(t => typeof t === 'string' && t.trim()).slice(0, 4) : [],
      confidence: item.confidence === '高' ? '高' : '中',
      reason: typeof item.reason === 'string' ? item.reason.trim().slice(0, 120) : '',
    });
    if (out.length >= limits.maxCandidates) break;
  }
  return out;
}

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
export function dedupeAgainst(
  candidates: readonly ExtractCandidate[],
  existing: readonly ExistingMemory[],
): ExtractCandidate[] {
  const existingByKey = new Map<string, string[]>();
  const push = (key: string, value: string): void => {
    if (key === '') return;
    const list = existingByKey.get(key);
    if (list === undefined) existingByKey.set(key, [value]);
    else list.push(value);
  };
  for (const entry of existing) {
    const key = normalizeTopic(sanitizeWritableText(entry?.topic));
    const value = sanitizeWritableText(entry?.summary);
    push(key, value);
  }
  return candidates.filter(candidate => {
    const key = normalizeTopic(sanitizeWritableText(candidate.topic));
    const value = sanitizeWritableText(candidate.summary);
    const sameKey = existingByKey.get(key);
    if (sameKey !== undefined) {
      // 同 key：最终值完全相同才算重复；值不同放行给写入侧按最新覆盖。
      return !sameKey.some(old => old === value);
    }
    // 不同 key：摘要包含关系视为重复（新的更长 / 旧的更长都算）。
    const summary = value.toLowerCase();
    if (summary.length === 0) return true;
    for (const [oldKey, oldValues] of existingByKey) {
      if (oldKey === key) continue;
      for (const old of oldValues) {
        const lower = old.toLowerCase();
        if (lower.length > 8 && (lower.includes(summary) || summary.includes(lower))) return false;
      }
    }
    return true;
  });
}

/**
 * 候选不足 3 个标签时补的来源标签——如实说明「这条是自动提取的」，不编造内容。
 * 至少要有 3 个唯一值：正式库契约要求 3–6 个标签，标签为空或只有一个时也要能补满。
 */
const FALLBACK_TAGS = ['自动提取', '对话', '未分类'];

/**
 * 把落盘格式的保留序列改写成语义等价、不触发解析的写法。
 *
 * 自动提取与面板 inbox 都不经过 `parseCandidates`，直接进 `rememberCandidate`；
 * 一旦候选里带 `]` / ` ——` / ` | `，序列化才抛错，那一轮归档或那一条写入就废了。
 * 这里在入口就改写，保证写进去的一定是能落盘的文本。
 */
export function sanitizeWritableText(text: unknown): string {
  return String(text ?? '')
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\]/g, '］')
    .replace(/ ——/g, ' —')
    .replace(/ \| /g, ' / ')
    .replace(/；(?=\s*(?:tags|event_at|observed_at|updated_at):)/g, '，')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeTag(tag: string): string {
  return sanitizeWritableText(tag).replace(/,/g, '，').slice(0, 24);
}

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
export function toRememberCandidate(candidate: {
  readonly topic?: string;
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly confidence?: string;
  readonly reason?: string;
} | null | undefined): RememberCandidate {
  const key = sanitizeWritableText(candidate && candidate.topic);
  const value = sanitizeWritableText(candidate && candidate.summary);
  const tags: string[] = [];
  const rawTags: any[] = Array.isArray(candidate && candidate.tags) ? candidate!.tags as any[] : [];
  for (const tag of rawTags) {
    const text = sanitizeTag(tag);
    if (text !== '' && !tags.includes(text)) tags.push(text);
  }
  for (const fallback of FALLBACK_TAGS) {
    if (tags.length >= 3) break;
    if (!tags.includes(fallback)) tags.push(fallback);
  }
  const confidence = candidate && candidate.confidence === '高'
    ? '高'
    : candidate && candidate.confidence === '低' ? '低' : '中';
  return {
    key,
    value,
    reason: sanitizeWritableText(candidate && candidate.reason),
    tags: tags.slice(0, 6),
    confidence,
    pin: false,
    event_at: null,
  };
}

/** 把对话消息拼成纯文本（只取用户与 assistant 的文本块）。 */
export function renderTranscript(
  messages: readonly Record<string, unknown>[],
  options: { readonly maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 24000;
  const parts: string[] = [];
  for (const message of messages) {
    const role = message && message.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim();
    if (!text) continue;
    parts.push(`${role === 'user' ? '用户' : '助手'}: ${text}`);
  }
  let joined = parts.join('\n\n');
  if (joined.length > maxChars) joined = joined.slice(-maxChars);
  return joined;
}
