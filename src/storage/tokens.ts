import type { TokenCodec } from '../adapters/ports.ts';

/**
 * 确定性的 token 估算（v6 的注入上限只需要稳定的相对量级）。
 *
 * 规则：CJK 字符按 1 token 计，其余字符按 4 字符 1 token 向上取整。
 * 这不是任何具体模型的真实分词器；换模型时只需要替换这一处，不改调用方。
 */
const WIDE = /[\u2e80-\u2fff\u3040-\u30ff\u31c0-\u31ef\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

function isWide(char: string): boolean {
  return WIDE.test(char);
}

export function countTokens(text: string): number {
  let wide = 0;
  let narrow = 0;
  for (const char of text) {
    if (isWide(char))
      wide += 1;
    else
      narrow += 1;
  }
  return wide + Math.ceil(narrow / 4);
}

export function truncateToTokens(text: string, maxTokens: number): string {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 0) {
    throw new RangeError('token 上限必须是非负安全整数');
  }
  if (countTokens(text) <= maxTokens)
    return text;
  let wide = 0;
  let narrow = 0;
  let end = 0;
  for (const char of text) {
    const nextWide = wide + (isWide(char) ? 1 : 0);
    const nextNarrow = narrow + (isWide(char) ? 0 : 1);
    if (nextWide + Math.ceil(nextNarrow / 4) > maxTokens)
      break;
    wide = nextWide;
    narrow = nextNarrow;
    end += char.length;
  }
  return text.slice(0, end);
}

export function createTokenCodec(): TokenCodec {
  return { count: countTokens, truncate: truncateToTokens };
}
