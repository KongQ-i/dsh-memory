/**
 * 可观测性数据的脱敏与截断原语。
 *
 * 遥测与运行日志都不允许落完整问题、回答、正文、密钥或敏感路径：
 * 这里集中处理「敏感判定 → 整体隐藏」「普通文本 → 替换片段」「长度截断」，
 * 供 telemetry / runtime-log / memory-use / tools 复用，避免各处规则漂移。
 */
import { createHash } from 'node:crypto';

/** 会话 id 的不可逆短哈希：面板/日志只展示这个值，不落原始 sessionId。 */
export function hashSessionId(sessionId: string): string {
  const raw = typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'unknown';
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
}

/** 按 Unicode 码点截断，结果长度（码点数）不超过 maxChars；发生截断时末尾补 `…`。 */
export function clipChars(text: string, maxChars: number): string {
  if (typeof text !== 'string')
    return '';
  if (!Number.isFinite(maxChars) || maxChars <= 0)
    return '';
  const limit = Math.floor(maxChars);
  const chars = Array.from(text);
  if (chars.length <= limit)
    return text;
  if (limit === 1)
    return '…';
  return `${chars.slice(0, limit - 1).join('')}…`;
}

/**
 * 敏感内容判定：一旦命中，查询预览整体不留原文（只回脱敏占位）。
 * 规则宁紧勿松：密钥格式、键值对形式的敏感词、证件/卡号、超长 token。
 */
const SENSITIVE_QUERY_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-(?:proj-)?[A-Za-z0-9_-]{8,}\b/,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{10,}\b/,
  /\bAKIA[0-9A-Z]{12,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/i,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie)\b\s*(?:[:=：]|is|是|为)\s*\S+/i,
  /(?:密码|口令|私钥|密钥|验证码|令牌|身份证号?|银行卡号?)\s*(?:[:=：]|是|为)\s*\S+/,
  /(?:身份证|银行卡)\D{0,4}\d{6,}/,
  /\b\d{15,19}\b/,
  /\b[A-Za-z0-9+/=_-]{32,}\b/,
];

export function containsSensitive(text: string): boolean {
  if (typeof text !== 'string' || text === '')
    return false;
  return SENSITIVE_QUERY_PATTERNS.some(pattern => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

/** 文本脱敏：替换密钥格式、敏感键值与绝对路径，不改变其余语义。 */
const REDACT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:sk|pk|rk)-(?:proj-)?[A-Za-z0-9_-]{6,}\b/g, '[已脱敏]'],
  [/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{8,}\b/g, '[已脱敏]'],
  [/\bAKIA[0-9A-Z]{12,}\b/g, '[已脱敏]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [已脱敏]'],
  [/\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie)(\s*[:=：]\s*)([^\s,;，；"'`]+)/gi, '$1$2[已脱敏]'],
  [/(密码|口令|私钥|密钥|验证码|令牌)(\s*(?:[:=：]|是|为)\s*)([^\s，。；,.;"'`]+)/g, '$1$2[已脱敏]'],
  [/\b\d{15,19}\b/g, '[已脱敏]'],
  [/\b[A-Za-z0-9+/=_-]{40,}\b/g, '[已脱敏]'],
  // 绝对路径整体折叠为占位：不落用户名/目录结构。
  [/[A-Za-z]:[\\/][^\s"'`,;)}\]]*/g, '<path>'],
  [/\\\\[^\s"'`,;)}\]]+/g, '<path>'],
  [/(?<![\w])\/(?:Users|home|root|etc|var|tmp|opt|mnt|private|Volumes|srv)\/[^\s"'`,;)}\]]*/g, '<path>'],
];

export function redactText(input: string, maxChars: number = 300): string {
  if (typeof input !== 'string' || input === '')
    return '';
  let text = input;
  for (const rule of REDACT_RULES) {
    const [pattern, replacement] = rule;
    pattern.lastIndex = 0;
    text = text.replace(pattern, replacement);
  }
  return clipChars(text, maxChars);
}

/** 用于日志消息：折叠换行/连续空白，再脱敏截断。 */
export function sanitizeLogMessage(input: string, maxChars: number = 300): string {
  if (typeof input !== 'string')
    return '';
  return redactText(input.replace(/\s+/g, ' ').trim(), maxChars);
}

/**
 * 查询预览：≤maxChars（默认 60）；敏感命中则整体返回占位，不留原文。
 */
export function sanitizePreview(raw: unknown, maxChars: number = 60): string {
  if (typeof raw !== 'string')
    return '';
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat === '')
    return '';
  if (containsSensitive(flat))
    return '[已脱敏]';
  return clipChars(flat, maxChars);
}

const BLOCKED_DATA_KEYS = new Set([
  'value', 'content', 'body', 'text', 'question', 'answer', 'prompt', 'messages',
  'query', 'querypreview', 'password', 'passwd', 'pwd', 'secret', 'token',
  'access_token', 'refresh_token', 'api_key', 'apikey', 'authorization', 'cookie',
  'private_key', 'privatekey', 'reason', 'summary', 'tags', 'raw', 'backup',
  'backupcontent', 'memory', 'memories', 'entry', 'entries',
]);

function isBlockedDataKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (BLOCKED_DATA_KEYS.has(lower))
    return true;
  return /(?:password|passwd|secret|apikey|api_key|authorization|cookie|private_key|privatekey)/i.test(lower);
}

/**
 * 结构化数据脱敏：丢弃正文/问题/密钥类字段，递归限制深度、键数与数组长度，
 * 字符串统一走 redactText。非有限数字/函数/符号直接丢弃或转为占位。
 */
export function sanitizeLogData(value: unknown, depth: number = 0, maxDepth: number = 4): unknown {
  if (value === null || value === undefined)
    return null;
  if (typeof value === 'string')
    return redactText(value, 240);
  if (typeof value === 'number')
    return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean')
    return value;
  if (typeof value !== 'object')
    return undefined;
  if (depth >= maxDepth)
    return '[truncated]';
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value.slice(0, 32)) {
      const sanitized = sanitizeLogData(item, depth + 1, maxDepth);
      if (sanitized !== undefined)
        out.push(sanitized);
    }
    return out;
  }
  if (value instanceof Error) {
    const code = (value as unknown as { code?: unknown }).code;
    return {
      name: value.name.slice(0, 40),
      message: redactText(value.message, 200),
      ...(typeof code === 'string' ? { code: redactText(code, 40) } : {}),
    };
  }
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (count >= 32)
      break;
    if (isBlockedDataKey(key))
      continue;
    const safeKey = clipChars(key, 64);
    if (safeKey === '')
      continue;
    const sanitized = sanitizeLogData(item, depth + 1, maxDepth);
    if (sanitized === undefined)
      continue;
    out[safeKey] = sanitized;
    count += 1;
  }
  return out;
}

/** 错误文本脱敏截断：不把带绝对路径/密钥的完整堆栈写进遥测/日志。 */
export function sanitizeError(error: unknown, maxChars: number = 120): string {
  if (error === null || error === undefined)
    return '';
  let text: string;
  if (error instanceof Error) {
    const code = (error as unknown as { code?: unknown }).code;
    text = `${error.name}: ${error.message}${typeof code === 'string' && code !== '' ? ` (${code})` : ''}`;
  }
  else if (typeof error === 'string') {
    text = error;
  }
  else {
    try {
      text = typeof (error as { message?: unknown }).message === 'string'
        ? String((error as { message: string }).message)
        : JSON.stringify(error);
    }
    catch {
      text = String(error);
    }
  }
  return redactText(text.replace(/\s+/g, ' ').trim(), maxChars);
}
