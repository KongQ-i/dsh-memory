/**
 * 记忆库迁移。
 *
 * 插件运行期间无法切换自己的记忆根目录（root 在 `apply()` 时确定），所以这个工具
 * 不做「热切换」，只做迁移里最容易出错的那一半：
 *
 *   1. 目标必须位于 allowed_relocate_roots 白名单；**白名单为空即拒绝**
 *      （1.3.7 之前为空等于不限制，模型可以把整个库复制到任意目录）
 *   2. 校验目标路径可用、不与源嵌套、目录为空
 *   3. 持归档锁复制全部文件（跳过 `.lock`），避免复制到半写状态
 *   4. 复制后逐文件核对**内容哈希**，而不只是行数
 *   5. **原目录保持原样**，作为备份
 *
 * 迁移成功后由用户改配置指向新路径并重启 DSH，再自行删除旧目录。
 */
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { MemoryConfig } from '../config.ts';
import { resolveConfig } from '../config.ts';
import type { UtcInstant } from '../contracts.ts';
import { assertAllowedRelocateTarget } from '../security/policy.ts';
import { withArchiveLock } from './lock.ts';
import { assertRootWritable, checkMemoryRoot, isWithin } from './paths.ts';
import { readIndexStatus } from './status.ts';

export interface RelocateOptions {
  readonly root: string;
  readonly target: string;
  /** 只做校验，不复制任何文件。 */
  readonly dryRun?: boolean;
  /** 只放宽同步盘/网络盘告警，不能放宽 allowed_relocate_roots 白名单。 */
  readonly allowUnsafeTarget?: boolean;
  readonly config?: MemoryConfig;
  readonly now?: UtcInstant;
  readonly runId?: string;
}

export interface RelocateResult {
  readonly ok: boolean;
  readonly target: string;
  readonly dryRun: boolean;
  readonly copiedFiles: number;
  readonly copiedBytes: number;
  readonly rowsBefore: number;
  readonly rowsAfter: number;
  /** 可放行但需要知情的提示。 */
  readonly warnings: readonly string[];
  /** 阻断性问题。 */
  readonly problems: readonly string[];
  /** 迁移完成后需要的动作。 */
  readonly nextSteps: readonly string[];
}

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * 逐文件哈希清单：只比较相对路径 + 内容哈希，源与目标都排除运行期锁目录。
 */
async function snapshot(dir: string, excluded: ReadonlySet<string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  async function walk(current: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    }
    catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      const key = relative(dir, full).split(sep).join('/');
      if (excluded.has(key) || excluded.has(entry.name))
        continue;
      if (entry.isSymbolicLink())
        continue;
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile())
        continue;
      try {
        out.set(key, sha256(await readFile(full)));
      }
      catch {
        // 复制前后各统计一次，读不到就不计入。
      }
    }
  }
  await walk(dir);
  return out;
}

function expand(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '~')
    return resolve(homedir());
  if (trimmed.startsWith('~') && (trimmed[1] === '/' || trimmed[1] === sep)) {
    return resolve(join(homedir(), trimmed.slice(2)));
  }
  return resolve(trimmed);
}

/** 列出目录里的符号链接（相对路径）。迁移不允许把链接带进新库。 */
async function findSymlinks(dir: string, excluded: ReadonlySet<string>): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(current, { withFileTypes: true });
    }
    catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      const key = relative(dir, full).split(sep).join('/');
      if (excluded.has(key) || excluded.has(entry.name))
        continue;
      if (entry.isSymbolicLink()) {
        out.push(key);
        continue;
      }
      if (entry.isDirectory())
        await walk(full);
    }
  }
  await walk(dir);
  return out;
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : '';
}

type TargetState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'nonempty' }
  | { readonly kind: 'not-directory' }
  | { readonly kind: 'unusable'; readonly code: string };

/** 读取目标当前真实状态；判空与落位前复核共用同一套判定。 */
async function inspectTarget(target: string): Promise<TargetState> {
  let info;
  try {
    info = await lstat(target);
  }
  catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT')
      return { kind: 'missing' };
    return { kind: 'unusable', code };
  }
  if (info.isSymbolicLink() || !info.isDirectory())
    return { kind: 'not-directory' };
  try {
    const entries = await readdir(target);
    return entries.length === 0 ? { kind: 'empty' } : { kind: 'nonempty' };
  }
  catch (error) {
    return { kind: 'unusable', code: errorCode(error) };
  }
}

function targetProblem(state: TargetState): string | null {
  switch (state.kind) {
    case 'missing':
    case 'empty':
      return null;
    case 'nonempty':
      return '目标目录已存在且非空：为避免覆盖，请换一个空目录或先手动清理';
    case 'not-directory':
      return '目标路径已存在但不是普通目录：为避免覆盖，请换一个空目录';
    case 'unusable':
      return `无法访问目标目录（${state.code || '未知错误'}）`;
  }
}

/** 目标目录是否可用：不存在或为空才放行。 */
async function prepareTarget(target: string, problems: string[]): Promise<boolean> {
  const problem = targetProblem(await inspectTarget(target));
  if (problem !== null) {
    problems.push(problem);
    return false;
  }
  return true;
}

/**
 * 把已验证的 staging 目录落位到目标。
 *
 * 只在目标「仍不存在或仍为空」时动手：曾经存在的空目录用 rmdir 摘掉（非空会失败，
 * 不会删里面任何文件），再用同父目录的 rename 原子落位。目标在复制期间被别人写入
 * 任何文件时只返回失败，绝不 rm -rf 目标。
 */
async function placeStaging(staging: string, target: string): Promise<{ ok: boolean; problem?: string }> {
  const state = await inspectTarget(target);
  if (state.kind === 'nonempty') {
    return { ok: false, problem: '目标目录在迁移期间变为非空：已保留其中内容，迁移结果未落位' };
  }
  if (state.kind === 'not-directory') {
    return { ok: false, problem: '目标路径在迁移期间被其他文件占用：已保留原状，迁移结果未落位' };
  }
  if (state.kind === 'unusable') {
    return { ok: false, problem: `落位前无法访问目标目录（${state.code || '未知错误'}）` };
  }
  if (state.kind === 'empty') {
    try {
      await rmdir(target);
    }
    catch (error) {
      const code = errorCode(error);
      if (code !== 'ENOENT') {
        return { ok: false, problem: `目标目录在落位前发生变化（${code || '未知错误'}）：已保留原状，迁移结果未落位` };
      }
    }
  }
  try {
    await rename(staging, target);
    return { ok: true };
  }
  catch (error) {
    const detail = errorCode(error) || (error instanceof Error ? error.message : '未知错误');
    return { ok: false, problem: `无法把迁移结果落位到目标目录（${detail}）：已保留目标原状` };
  }
}

export async function relocateMemory(options: RelocateOptions): Promise<RelocateResult> {
  const config = resolveConfig(options.config ?? {});
  const root = expand(options.root);
  // 源库所在的根若不允许写入（同步盘/网络盘且未显式放行），连锁都不该在其中创建。
  assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
  const targetInput = options.target;
  const warnings: string[] = [];
  const problems: string[] = [];
  let target: string;
  try {
    const allowed = assertAllowedRelocateTarget(targetInput, config);
    target = allowed.target;
    if (allowed.warning !== null)
      warnings.push(allowed.warning);
  }
  catch (error) {
    problems.push(error instanceof Error ? error.message : '迁移目标未被允许');
    target = expand(targetInput);
  }
  const targetCheck = checkMemoryRoot(target, { allowUnsafe: options.allowUnsafeTarget === true });
  problems.push(...targetCheck.problems);
  for (const warning of targetCheck.warnings)
    if (!warnings.includes(warning))
      warnings.push(warning);
  // 与源的关系：相同或嵌套都会把库搞坏
  if (target === root) {
    problems.push('目标目录与当前记忆库相同，无需迁移');
  }
  else if (isWithin(root, target)) {
    problems.push('目标目录位于当前记忆库内部，会导致递归复制');
  }
  else if (isWithin(target, root)) {
    problems.push('当前记忆库位于目标目录内部，复制会互相覆盖');
  }
  const before = await readIndexStatus(root);
  if (!before.ok) {
    problems.push(`当前记忆库不可读：${before.problem ?? '未知问题'}`);
  }
  if (problems.length === 0)
    await prepareTarget(target, problems);
  if (problems.length > 0) {
    return {
      ok: false, target, dryRun: options.dryRun === true,
      copiedFiles: 0, copiedBytes: 0,
      rowsBefore: before.rows, rowsAfter: 0,
      warnings, problems, nextSteps: [],
    };
  }
  if (options.dryRun === true) {
    return {
      ok: true, target, dryRun: true,
      copiedFiles: 0, copiedBytes: 0,
      rowsBefore: before.rows, rowsAfter: 0,
      warnings, problems: [],
      nextSteps: [`确认无误后再次调用并去掉 dry_run，即可把 ${before.rows} 条记忆复制到目标目录`],
    };
  }
  const now = options.now ?? new Date().toISOString();
  const runId = options.runId ?? `relocate-${Date.parse(now).toString(36)}`;
  const lockDir = join(root, '.lock');
  return withArchiveLock(lockDir, {
    runId, pid: process.pid, acquiredAt: now, heartbeatAt: now,
  }, {
    now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
  }, async (assertHeld): Promise<RelocateResult> => {
    // 取锁前判空只是早退优化；真正的判空要在锁内再做一次，否则「判空 → 取锁」
    // 之间别人往目标里写的文件会被后面的复制/清理动作覆盖或删掉。
    const lockedProblem = targetProblem(await inspectTarget(target));
    if (lockedProblem !== null) {
      problems.push(lockedProblem);
      return {
        ok: false, target, dryRun: false,
        copiedFiles: 0, copiedBytes: 0,
        rowsBefore: before.rows, rowsAfter: 0,
        warnings, problems, nextSteps: [],
      };
    }
    // 运行期锁目录不复制：目标库不该带着一把旧锁出生；也避免复制过程中锁被释放导致 ENOENT。
    // 包括归档锁、inbox 锁与每日任务锁（.auto-import.lock / .consolidate.lock 等 .*.lock）。
    // `.debug.log` 也是运行期日志（宿主随时追加），复制它会让逐文件哈希比对随日志写入而失败。
    const runtimeDirs = ['.lock', '.inbox.lock', '.auto-import.lock', '.consolidate.lock', '.debug.log'];
    const isRuntime: (source: string) => boolean = source => {
      const rel = relative(root, source);
      if (rel === '' || rel.startsWith('..'))
        return false;
      const first = rel.split(sep)[0] ?? '';
      return runtimeDirs.includes(first) || /^\.[A-Za-z0-9_-]+\.lock$/.test(first);
    };
    // 先在同父目录建专属 staging（与目标同盘，rename 可原子落位），所有复制与
    // 校验都在 staging 里做；失败只清理自己创建的 staging，永远不对目标 rm -rf。
    await mkdir(dirname(target), { recursive: true });
    const staging = await mkdtemp(join(dirname(target), '.dsh-memory-relocate-'));
    let placed = false;
    try {
      await assertHeld();
      // 符号链接不能拷进新库：snapshot 跳过它们，所以哈希比对发现不了，
      // 结果是新库里带着指向根外的链接，还报 ok:true。直接排除。
      try {
        await cp(root, staging, {
          recursive: true,
          filter: source => !isRuntime(source),
          dereference: false,
          verbatimSymlinks: true,
        });
      }
      catch (error) {
        throw new Error(`复制中断，已清理半成品临时目录：${error instanceof Error ? error.message : String(error)}`);
      }
      // 复制后再扫一遍：staging 里若出现符号链接，整次迁移判失败并丢弃 staging。
      const linkedIn = await findSymlinks(staging, new Set(runtimeDirs));
      if (linkedIn.length > 0)
        problems.push(`目标包含符号链接（${linkedIn.slice(0, 3).join(', ')}），已中止并清理`);
      const sourceFiles = await snapshot(root, new Set(runtimeDirs));
      const targetFiles = await snapshot(staging, new Set(runtimeDirs));
      const mismatched: string[] = [];
      for (const [key, digest] of sourceFiles) {
        if (targetFiles.get(key) !== digest)
          mismatched.push(key);
      }
      for (const key of targetFiles.keys())
        if (!sourceFiles.has(key))
          mismatched.push(key);
      if (mismatched.length > 0) {
        problems.push(`复制后内容不一致：${mismatched.slice(0, 5).join(', ')}`
          + (mismatched.length > 5 ? ` 等 ${mismatched.length} 项` : ''));
      }
      let copiedBytes = 0;
      for (const key of sourceFiles.keys()) {
        try {
          copiedBytes += (await stat(join(root, key))).size;
        }
        catch {
          // 已通过哈希比对，大小只是展示值。
        }
      }
      const after = await readIndexStatus(staging);
      if (!after.ok) {
        problems.push(`复制后目标库不可读：${after.problem ?? '未知问题'}`);
      }
      else if (after.rows !== before.rows) {
        problems.push(`复制后行数不一致（原 ${before.rows}，新 ${after.rows}）`);
      }
      if (before.indexExists && !after.indexExists) {
        problems.push('复制后目标库缺少 INDEX.md');
      }
      if (problems.length > 0) {
        return {
          ok: false, target, dryRun: false,
          copiedFiles: sourceFiles.size, copiedBytes,
          rowsBefore: before.rows, rowsAfter: after.rows,
          warnings, problems,
          nextSteps: ['迁移未完成，已清理本次临时目录，原目录未被改动，可直接重试'],
        };
      }
      // 落位前最后复核一次持锁与目标状态。
      await assertHeld();
      const placement = await placeStaging(staging, target);
      if (!placement.ok) {
        problems.push(placement.problem ?? '迁移结果无法落位到目标目录');
        return {
          ok: false, target, dryRun: false,
          copiedFiles: sourceFiles.size, copiedBytes,
          rowsBefore: before.rows, rowsAfter: after.rows,
          warnings, problems,
          nextSteps: ['迁移未完成，已清理本次临时目录，原目录未被改动，可直接重试'],
        };
      }
      placed = true;
      return {
        ok: true,
        target,
        dryRun: false,
        copiedFiles: sourceFiles.size,
        copiedBytes,
        rowsBefore: before.rows,
        rowsAfter: after.rows,
        warnings,
        problems,
        nextSteps: [
          '原目录已保留作为备份，未删除',
          '把 profile 里的 memory_root 改成新路径（或设置 DSH_MEMORY_ROOT）',
          '重启 DSH 后确认「记忆」面板能读到新库',
          '确认无误后，再手动删除或归档原目录',
        ],
      };
    }
    finally {
      // 只清理自己创建的 staging；落位成功后 staging 已被 rename 走，不再存在。
      if (!placed)
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
