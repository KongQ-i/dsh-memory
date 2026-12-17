/**
 * 路径与内容的安全策略（0.7.2）。
 *
 * 设计原则：模型可以调用工具，但不能凭一个参数把本机任意目录变成读取源或写入目标。
 * `extra_roots` 与 `relocate.target` 只有在用户通过配置显式列入白名单时才放行。
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { MemoryConfig } from '../config.ts';
import { isNetworkPath, syncedSegment } from '../storage/paths.ts';

/** 把任意会话 id 映射成可安全用于文件名与 receipt key 的片段。 */
export function safeSessionId(sessionId: string): string {
  const raw = typeof sessionId === 'string' && sessionId !== '' ? sessionId : 'unknown';
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 32);
}

export function stableStepKey(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\u0000'), 'utf8').digest('hex').slice(0, 16);
}

export function expandHome(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '~')
    return resolve(homedir());
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${sep}`))
    return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

function isUnder(base: string, candidate: string): boolean {
  const rest = relative(base, candidate);
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
}

/** 所有自由文本字段的长度上限，防止单条记忆撑爆 INDEX/facts。 */
export function assertFieldLengths(candidate: {
  key: string;
  value: string;
  reason: string;
  tags: readonly string[];
}, maxChars: number): void {
  const fields: Array<[string, string]> = [
    ['key', candidate.key],
    ['value', candidate.value],
    ['reason', candidate.reason],
    ...candidate.tags.map((tag, index): [string, string] => [`tags[${index}]`, tag]),
  ];
  for (const [name, value] of fields) {
    if (typeof value !== 'string')
      throw new TypeError(`${name} 必须是字符串`);
    if (value.length > maxChars)
      throw new RangeError(`${name} 超过 ${maxChars} 字符上限`);
  }
}

/**
 * 额外导入根目录白名单校验。
 *
 * 白名单为空表示**禁用**：不配置 `allowed_import_roots` 就不允许任何额外目录。
 * （0.7.1–1.3.6 是「为空即不限制」，模型可以拿 extra_roots 读取本机任意目录的 .md，
 * 写进记忆库后再用 memory_read_entry 读回来。）
 * 网络路径一律拒绝，避免把 UNC 路径变成任意文件读取入口。
 */
export function assertAllowedExtraRoots(roots: readonly string[], config: MemoryConfig): string[] {
  if (!Array.isArray(roots) || roots.length === 0)
    return [];
  if (roots.length > config.max_extra_roots)
    throw new RangeError(`额外导入目录不得超过 ${config.max_extra_roots} 个`);
  const allowed = config.allowed_import_roots.map(expandHome);
  return roots.map(raw => {
    const target = expandHome(raw);
    if (isNetworkPath(raw.trim()))
      throw new TypeError('额外导入目录不得为网络路径');
    if (allowed.length === 0)
      throw new RangeError(`未配置 allowed_import_roots，拒绝额外导入目录：${target}`);
    if (!allowed.some(base => isUnder(base, target)))
      throw new RangeError(`额外导入目录不在白名单内: ${target}`);
    return target;
  });
}

/**
 * 迁移目标白名单校验。
 *
 * 白名单为空表示**禁用**：不配置 `allowed_relocate_roots` 就不允许迁移。
 * （0.7.1–1.3.6 是「为空即不限制」，模型可以把整个记忆库复制到任意目录。）
 * 同步盘只给警告，不阻断；网络盘由 `checkMemoryRoot` 按 `allow_unsafe_target` 决定。
 */
export function assertAllowedRelocateTarget(target: string, config: MemoryConfig): {
  target: string;
  warning: string | null;
} {
  const allowed = config.allowed_relocate_roots.map(expandHome);
  const resolved = expandHome(target);
  if (isNetworkPath(target.trim()))
    throw new TypeError('迁移目标不得为网络路径');
  if (allowed.length === 0)
    throw new RangeError(`未配置 allowed_relocate_roots，拒绝迁移到：${resolved}`);
  if (!allowed.some(base => isUnder(base, resolved)))
    throw new RangeError(`迁移目标不在白名单内: ${resolved}`);
  const synced = syncedSegment(resolved);
  if (synced !== null)
    return { target: resolved, warning: `目标位于同步目录（${synced}），多设备并发写入可能互相覆盖` };
  return { target: resolved, warning: null };
}
