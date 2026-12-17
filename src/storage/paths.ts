/**
 * 记忆根目录的路径策略与包含性判定（v6 §7.2）。
 *
 * 这里只做字符串与路径语义层面的判定，不访问文件系统：
 * 符号链接、junction、硬链接的真实越界必须由后续的 fs 层用 `realpath` 校验，
 * 本模块的 `isWithin` 不能替代那一步。
 */
import { execFileSync } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';

export interface RootCheck {
  readonly ok: boolean;
  /** 致命问题：目录不可用。 */
  readonly problems: readonly string[];
  /** 可以放行但需要知情的问题（同步盘、网络盘）。 */
  readonly warnings: readonly string[];
}

export interface RootCheckOptions {
  /**
   * 允许把记忆根目录放在同步盘或网络盘上。
   *
   * 默认关闭：本地文件锁只在本机有效，两台设备同时写同一个 facts.md 会互相覆盖。
   * 用户明确知道并接受这个风险时再打开。
   */
  readonly allowUnsafe?: boolean;
}

/** 常见同步盘目录名（按路径段精确匹配，不做前缀匹配，避免误伤 `onedrive-backup`）。 */
const SYNC_SEGMENTS = [
  'onedrive',
  'dropbox',
  'nutstore',
  '坚果云',
  'icloud drive',
  'google drive',
  'googledrive',
  'pcloud',
  'mega',
  'syncthing',
  'yandexdisk',
  'box sync',
];

/** UNC 路径：`\\server\share` 或 `//server/share`。 */
export function isNetworkPath(value: string): boolean {
  return /^[\\/]{2}/.test(value);
}

let mappedLettersCache: ReadonlySet<string> | null = null;

/**
 * 本机映射的网络盘符（Z:\ 这类）。
 *
 * 纯字符串判定看不出 Z: 是网络映射还是本地盘：Windows 下读一次注册表
 * `HKCU\Network\<盘符>`（映射盘的持久记录），之后缓存；也支持
 * `DSH_MEMORY_MAPPED_DRIVES=Z,Q` 显式声明（测试/受管环境用）。
 * 识别失败时按「不是映射盘」继续，不因探测失败阻断启动。
 */
export function mappedNetworkDriveLetters(): ReadonlySet<string> {
  if (mappedLettersCache !== null)
    return mappedLettersCache;
  const letters = new Set<string>();
  const declared = process.env['DSH_MEMORY_MAPPED_DRIVES'];
  if (typeof declared === 'string') {
    for (const item of declared.split(/[,\s;]+/)) {
      const letter = item.trim().replace(/:$/, '').toUpperCase();
      if (/^[A-Z]$/.test(letter))
        letters.add(letter);
    }
  }
  if (process.platform === 'win32') {
    try {
      const output = execFileSync('reg', ['query', 'HKCU\\Network'], {
        encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const line of output.split(/\r?\n/)) {
        const match = /^HKEY_CURRENT_USER\\Network\\([A-Za-z])(?:\\|$)/i.exec(line.trim());
        if (match !== null)
          letters.add(match[1]!.toUpperCase());
      }
    }
    catch {
      // 没有映射盘（HKCU\Network 不存在）或注册表工具不可用：按未命中处理。
    }
  }
  mappedLettersCache = letters;
  return letters;
}

/** 仅用于测试或环境变化后重新探测映射盘列表。 */
export function resetMappedNetworkDriveCache(): void {
  mappedLettersCache = null;
}

/** 路径是否位于映射的网络盘符上（如 `Z:\vault`）。 */
export function isMappedNetworkDrive(value: string): boolean {
  const match = /^([A-Za-z]):/.exec(value.trim());
  if (match === null)
    return false;
  return mappedNetworkDriveLetters().has(match[1]!.toUpperCase());
}

/** 进程内按根目录登记的 allow_unsafe_root 策略（供没有显式传配置的辅助写入口使用）。 */
const rootPolicyOverrides = new Map<string, boolean>();

function policyKey(root: string): string {
  const resolved = resolve(root);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function registerRootPolicy(root: string, allowUnsafe: boolean): void {
  rootPolicyOverrides.set(policyKey(root), allowUnsafe);
}

function resolveAllowUnsafe(root: string, options: RootCheckOptions): boolean {
  if (typeof options.allowUnsafe === 'boolean')
    return options.allowUnsafe;
  return rootPolicyOverrides.get(policyKey(root)) === true;
}

/** 返回命中的同步盘目录名，未命中为 null。 */
export function syncedSegment(value: string): string | null {
  for (const segment of value.split(/[\\/]+/)) {
    const normalized = segment.trim().toLowerCase();
    if (normalized !== '' && SYNC_SEGMENTS.includes(normalized))
      return normalized;
  }
  return null;
}

export function checkMemoryRoot(root: string, options: RootCheckOptions = {}): RootCheck {
  const problems: string[] = [];
  const warnings: string[] = [];
  const soft = resolveAllowUnsafe(root, options) ? warnings : problems;
  if (root.trim() === '') {
    problems.push('记忆根目录为空');
  }
  else if (!isAbsolute(root)) {
    problems.push('记忆根目录必须是绝对路径');
  }
  if (isNetworkPath(root)) {
    soft.push('记忆根目录位于网络盘：本地锁不跨设备生效，多端同时写入可能互相覆盖');
  }
  else if (isMappedNetworkDrive(root)) {
    soft.push('记忆根目录位于映射的网络盘：本地锁不跨设备生效，多端同时写入可能互相覆盖');
  }
  const synced = syncedSegment(root);
  if (synced !== null) {
    soft.push(`记忆根目录位于同步目录（${synced}）：多设备并发写入可能互相覆盖`);
  }
  return { ok: problems.length === 0, problems, warnings };
}

/**
 * 写入门控：根策略不通过（`allow_unsafe_root=false` 且根在同步盘/网络盘/映射盘等）时直接拒绝，
 * 返回人话错误；`allow_unsafe_root=true` 时保留告警但不拦（D4）。
 */
export function assertRootWritable(root: string, options: RootCheckOptions = {}): void {
  const check = checkMemoryRoot(root, options);
  if (!check.ok) {
    throw new Error(
      `记忆根目录策略拒绝写入：${check.problems.join('；')}。`
      + '如果确认要在该位置使用，请在面板打开「允许不安全根目录」（allow_unsafe_root）后重试。',
    );
  }
}

/**
 * `candidate` 解析后是否仍在 `root` 内。绝对路径按自身解析；相对路径按 `root` 解析。
 * 等值视为在内（root 自身）。
 */
export function isWithin(root: string, candidate: string): boolean {
  const base = resolve(root);
  const target = resolve(base, candidate);
  const rest = relative(base, target);
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest));
}

export function assertWithin(root: string, candidate: string): string {
  const base = resolve(root);
  const target = resolve(base, candidate);
  if (!isWithin(base, target))
    throw new RangeError('路径越出记忆根目录');
  return target;
}
