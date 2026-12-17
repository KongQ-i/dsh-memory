/**
 * 同目录临时文件 + 原子替换（M1 写入底座）。
 *
 * 只保证"同一次写入要么整体可见、要么旧内容保留"，不保证断电后目录项已落盘：
 * Windows 无法对目录 fsync，跨平台的 durability 结论需要真实断电测试，当前未做。
 */
import { randomUUID } from 'node:crypto';
import { type FileHandle, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface AtomicWriteDeps {
  readonly open: typeof open;
  readonly rename: typeof rename;
  readonly unlink: typeof unlink;
  readonly randomId: () => string;
}

const defaultDeps: AtomicWriteDeps = { open, rename, unlink, randomId: () => randomUUID() };

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY', 'EMFILE', 'ENFILE']);
const RENAME_ATTEMPTS = 5;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function writeFileAtomic(
  target: string,
  content: string,
  overrides: Partial<AtomicWriteDeps> = {},
): Promise<void> {
  const io: AtomicWriteDeps = { ...defaultDeps, ...overrides };
  const temporary = join(dirname(target), `.${basename(target)}.${io.randomId()}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await io.open(temporary, 'wx');
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
  }
  catch (error) {
    await handle?.close().catch(() => undefined);
    await io.unlink(temporary).catch(() => undefined);
    throw error;
  }
  // rename 覆盖已存在目标时，Windows 上目标若正被别的进程打开（OneDrive 同步、
  // 杀毒扫描、编辑器持有句柄）会抛 EPERM/EACCES/EBUSY。这属于瞬时冲突，
  // 退避重试几次比让整轮归档失败划算——归档失败会被上层重试，代价更大。
  for (let attempt = 1;; attempt += 1) {
    try {
      await io.rename(temporary, target);
      return;
    }
    catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (attempt >= RENAME_ATTEMPTS || !RETRYABLE.has(code)) {
        await io.unlink(temporary).catch(() => undefined);
        throw error;
      }
      await sleep(10 * attempt);
    }
  }
}
