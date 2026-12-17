/**
 * 敏感信息扫描（v6 §7.1）。
 *
 * 只报告"规则名 + 字段位置 + 片段哈希 + 遮罩片段"，永远不回报命中的原文。
 * 规则是保守的显式模式：宁可漏掉长尾，也不要把普通中文记忆误判成密钥。
 */
import { createHash } from 'node:crypto';

export interface ScanRule {
  readonly name: string;
  readonly pattern: RegExp;
}

export interface ScanFinding {
  readonly rule: string;
  readonly location: string;
  readonly sha256_16: string;
  readonly masked: string;
}

/**
 * 统一敏感规则集：写入拦截（assertClean）、导入扫描（containsSecret）与自动提取过滤
 * （core/extract-rules.ts 的 SENSITIVE_PATTERNS 直接引用这里）共用同一组规则。
 *
 * 「赋值式」规则要求字段名 + 连接符 + 值，或已知密钥/证件/银行卡形态；裸词
 * （token 计数、密码学、secret 这个词、身份证照片）不会命中。
 */
export const DEFAULT_RULES: readonly ScanRule[] = [
  // 1a. 英文密钥字段名 + 赋值号：值只要不为空就算泄漏（`password = "hunter2"` 也算）。
  {
    name: 'assigned-secret',
    pattern: /\b(?:password|passwd|pwd|secret|api[\s_-]?key|apikey|access[\s_-]?key|private[\s_-]?key|auth[\s_-]?token|access[\s_-]?token|refresh[\s_-]?token|client[\s_-]?secret)\s*[:=]\s*\S+/i,
  },
  // 1b. 中文密钥字段名 + 是/为/：。「密码学」后面跟的是「学」不是连接词，不会命中。
  { name: 'cn-assigned-secret', pattern: /(?:密码|口令|密钥|凭证|令牌)\s*(?:是|为|：|:)\s*\S+/ },
  // 1c. 任意字段名 + 赋值，值像密钥：≥16 位无空格、字母数字混排。
  //     要求同时含字母和数字且 ≥16 位，日期/版本号/普通中文值都不会命中。
  {
    name: 'assigned-long-secret',
    pattern: /\b[\w.-]{2,}\s*[:=]\s*["']?(?=[A-Za-z0-9+/=_-]{16,}\b)(?=\S*[0-9])(?=\S*[A-Za-z])[A-Za-z0-9+/=_-]{16,}["']?/,
  },
  // 2. 已知密钥前缀与形态：OpenAI/Anthropic(sk-)、GitHub(ghp_/gho_/ghu_/ghs_/ghr_)、
  //    Slack(xox[baprs]-)、AWS(AKIA)、Google(AIza)、JWT(eyJ 开头两段)、PEM 私钥头、Bearer。
  //    长度下限拦掉 `sk-xxx` 这类占位符，也放过 `sk-learn` 这种库别名。
  { name: 'openai-key', pattern: /\bsk-[A-Za-z0-9_-]{8,}/i },
  { name: 'github-token', pattern: /\bgh[pousr]_[A-Za-z0-9]{16,}/i },
  { name: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{8,}/i },
  { name: 'aws-access-key', pattern: /\bAKIA[0-9A-Z]{12,}\b/i },
  { name: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{16,}/ },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
  { name: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/i },
  { name: 'bearer-token', pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i },
  // 3. PII 按号码形态拦：「不把身份证照片放云端」是正常偏好，
  //    而 18 位身份证号、16–19 位银行卡号仍然必须丢弃。
  { name: 'cn-id-card', pattern: /(?<!\d)\d{17}[\dXx](?!\d)/ },
  { name: 'bank-card', pattern: /(?<!\d)\d{16,19}(?!\d)/ },
];

/** 单一事实来源：导入扫描与写入拦截共用同一组规则。 */
export function containsSecret(text: string, rules: readonly ScanRule[] = DEFAULT_RULES): boolean {
  // 调用方可能传入带 g/y 标志的自定义规则：每次判定输入不同，从 lastIndex 0 开始。
  return rules.some(rule => {
    rule.pattern.lastIndex = 0;
    const hit = rule.pattern.test(text);
    rule.pattern.lastIndex = 0;
    return hit;
  });
}

function digest16(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

export function maskSecret(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 12 ? `${trimmed.slice(0, 3)}…${trimmed.slice(-3)}` : '…';
}

export function scanText(text: string, location: string, rules: readonly ScanRule[] = DEFAULT_RULES): readonly ScanFinding[] {
  const findings: ScanFinding[] = [];
  for (const rule of rules) {
    rule.pattern.lastIndex = 0;
    const match = rule.pattern.exec(text);
    rule.pattern.lastIndex = 0;
    if (match === null)
      continue;
    if (match[0] === '')
      continue;
    const matched = match[0];
    findings.push({
      rule: rule.name,
      location,
      sha256_16: digest16(matched),
      masked: maskSecret(matched),
    });
  }
  return findings;
}

/** 逐个字段扫描，`location` 取字段名。 */
export function scanFields(fields: Readonly<Record<string, string | null | undefined>>, rules: readonly ScanRule[] = DEFAULT_RULES): readonly ScanFinding[] {
  const findings: ScanFinding[] = [];
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || value === '')
      continue;
    findings.push(...scanText(value, name, rules));
  }
  return findings;
}

/** 命中即拒绝；错误消息只含规则名与字段名。 */
export function assertClean(fields: Readonly<Record<string, string | null | undefined>>, rules: readonly ScanRule[] = DEFAULT_RULES): void {
  const findings = scanFields(fields, rules);
  if (findings.length === 0)
    return;
  const summary = findings.map(finding => `${finding.rule}@${finding.location}`).join(', ');
  throw new TypeError(`内容包含敏感信息（${summary}），已拒绝写入`);
}
