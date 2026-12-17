/**
 * 真实文件系统层的包含性校验。
 *
 * `paths.isWithin` 只比较字符串；父目录是符号链接或 junction 时，词法上仍在根内，
 * 实际却写到根外。这里用 `realpath` 解析真实父目录后再判定一次。
 *
 * 边界：目标文件本身若已存在且是链接，会被 `join(parent, basename)` 覆盖成普通文件，
 * 不会顺着链接写出去；但"删除旧文件再写"的操作仍需调用方自己保证。
 */
import { appendFile, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { assertWithin, isWithin } from './paths.ts';

export interface ContainmentDeps {
  readonly realpath: typeof realpath;
}

const defaultDeps: ContainmentDeps = { realpath };

/**
 * 把 `root` 下的相对路径解析成真实绝对路径，并确认它没有因符号链接而越界。
 * 父目录必须已存在；目标文件可以不存在。
 */
export async function resolveWithinRealRoot(
  root: string,
  relative: string,
  overrides: Partial<ContainmentDeps> = {},
): Promise<string> {
  const io: ContainmentDeps = { ...defaultDeps, ...overrides };
  const realRoot = await io.realpath(root);
  const lexical = assertWithin(realRoot, relative);
  const realParent = await io.realpath(dirname(lexical));
  const resolved = join(realParent, basename(lexical));
  if (!isWithin(realRoot, resolved) || resolved === realRoot) {
    throw new RangeError('路径越出记忆根目录');
  }
  return resolved;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/**
 * 在根目录内创建目录（逐级校验已有的最近祖先真实路径仍在根内）。
 *
 * 不能直接 `mkdir(dirname, { recursive: true })` 再校验：若 `hits` 已被替换成指向根外的
 * 符号链接，递归 mkdir 会先在根外把子目录建出来，再校验已经晚了。
 */
export async function mkdirWithinRealRoot(root: string, relativeDir: string): Promise<string> {
  const realRoot = await realpath(root);
  const lexical = assertWithin(realRoot, relativeDir);
  if (lexical === realRoot)
    return realRoot;
  const rest: string[] = [];
  let cursor = lexical;
  let existing: string | null = null;
  for (;;) {
    try {
      existing = await realpath(cursor);
      break;
    }
    catch (error) {
      if (errorCode(error) !== 'ENOENT')
        throw error;
      const parent = dirname(cursor);
      if (parent === cursor)
        throw new RangeError('路径越出记忆根目录');
      rest.unshift(basename(cursor));
      cursor = parent;
    }
  }
  // 已有的最近祖先必须真实位于根内（父目录是符号链接/junction 时在这里拦住）。
  if (!isWithin(realRoot, existing!) || existing === realRoot && rest.length === 0)
    throw new RangeError('路径越出记忆根目录');
  let current = existing!;
  for (const segment of rest) {
    current = join(current, segment);
    await mkdir(current).catch((error: unknown) => {
      if (errorCode(error) !== 'EEXIST')
        throw error;
    });
    const real = await realpath(current);
    if (!isWithin(realRoot, real) || real === realRoot)
      throw new RangeError('路径越出记忆根目录');
  }
  return current;
}

/**
 * 追加写前的真实路径解析：目标文件若已存在且是指向根外的符号链接，必须拒绝
 * （appendFile 会跟随叶子链接写出根外；writeFileAtomic 的 rename 不会）。
 */
export async function resolveForAppend(root: string, relative: string): Promise<string> {
  const realRoot = await realpath(root);
  const lexical = assertWithin(realRoot, relative);
  const realParent = await realpath(dirname(lexical));
  let resolved = join(realParent, basename(lexical));
  if (!isWithin(realRoot, resolved) || resolved === realRoot)
    throw new RangeError('路径越出记忆根目录');
  try {
    const existing = await realpath(resolved);
    if (!isWithin(realRoot, existing) || existing === realRoot)
      throw new RangeError('路径越出记忆根目录');
    resolved = existing;
  }
  catch (error) {
    if (errorCode(error) !== 'ENOENT')
      throw error;
  }
  return resolved;
}

/** 统一的安全追加：先确保目录安全创建，再校验真实目标未越界。 */
export async function appendFileWithin(root: string, relative: string, content: string): Promise<void> {
  const parentRelative = dirname(relative);
  if (parentRelative !== '.' && parentRelative !== '')
    await mkdirWithinRealRoot(root, parentRelative);
  const target = await resolveForAppend(root, relative);
  await appendFile(target, content, 'utf8');
}

/** 统一的安全原子写：父目录逐级校验并在根内创建，目标父目录真实路径必须在根内。 */
export async function writeFileAtomicWithin(root: string, relative: string, content: string): Promise<void> {
  const parentRelative = dirname(relative);
  if (parentRelative !== '.' && parentRelative !== '')
    await mkdirWithinRealRoot(root, parentRelative);
  const target = await resolveWithinRealRoot(root, relative);
  await writeFileAtomic(target, content);
}
