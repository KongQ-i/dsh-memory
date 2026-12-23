/**
 * 受管 `.runtime/` 下的 JSONL 追加存储（遥测、结构化运行日志、使用回执共用）。
 *
 * 约束：
 *   - 路径一律限定在真实记忆根内；`.runtime` 与目标文件都拒绝符号链接（不跟随、不解析到根外）。
 *   - 按 UTC 日期分文件；单文件超过上限先轮转为 `<prefix>-<date>.<n>.jsonl` 再续写。
 *   - 保留期到期删除对应日期的文件；总大小超上限时从最旧文件开始淘汰（保留最新一份）。
 *   - 追加写入为同步短写（单行、有界重试），调用返回前已落盘：不会在宿主清理根目录时
 *     留下悬空的后台写操作；单行 O_APPEND 写入对同进程天然串行。
 *   - 读取时坏行/非对象行跳过；符号链接文件不读取。
 */
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isWithin } from './paths.ts';

export const RUNTIME_DIR = '.runtime';

export interface RuntimeStorePolicy {
  readonly prefix: string;
  readonly retentionDays: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

const MIB = 1024 * 1024;

export const TELEMETRY_POLICY: RuntimeStorePolicy = Object.freeze({
  prefix: 'telemetry', retentionDays: 30, maxFileBytes: 1 * MIB, maxTotalBytes: 32 * MIB,
});
export const RUNTIME_LOG_POLICY: RuntimeStorePolicy = Object.freeze({
  prefix: 'plugin', retentionDays: 14, maxFileBytes: 1 * MIB, maxTotalBytes: 16 * MIB,
});
export const USAGE_POLICY: RuntimeStorePolicy = Object.freeze({
  prefix: 'used', retentionDays: 30, maxFileBytes: 512 * 1024, maxTotalBytes: 4 * MIB,
});

export type RuntimeStoreErrorCode = 'symlink' | 'not-directory' | 'not-file' | 'containment' | 'invalid-policy';

export class RuntimeStoreError extends Error {
  readonly code: RuntimeStoreErrorCode;
  constructor(code: RuntimeStoreErrorCode, message: string) {
    super(message);
    this.name = 'RuntimeStoreError';
    this.code = code;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE']);
const MAX_APPEND_RETRIES = 2;
const SAFE_PREFIX = /^[a-z][a-z0-9_-]{0,31}$/;

function assertPolicy(policy: RuntimeStorePolicy): void {
  if (!SAFE_PREFIX.test(policy.prefix))
    throw new RuntimeStoreError('invalid-policy', '运行期存储前缀无效');
  if (!Number.isSafeInteger(policy.retentionDays) || policy.retentionDays < 1)
    throw new RuntimeStoreError('invalid-policy', '保留天数无效');
  if (!Number.isSafeInteger(policy.maxFileBytes) || policy.maxFileBytes < 256)
    throw new RuntimeStoreError('invalid-policy', '单文件上限无效');
  if (!Number.isSafeInteger(policy.maxTotalBytes) || policy.maxTotalBytes < policy.maxFileBytes)
    throw new RuntimeStoreError('invalid-policy', '总容量上限无效');
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface RuntimeFile {
  readonly name: string;
  readonly path: string;
  readonly day: string;
  readonly rotation: number;
  readonly size: number;
}

function parseFileName(policy: RuntimeStorePolicy, name: string): { day: string; rotation: number } | null {
  const pattern = new RegExp(`^${escapeRegExp(policy.prefix)}-(\\d{4}-\\d{2}-\\d{2})(?:\\.(\\d+))?\\.jsonl$`);
  const match = pattern.exec(name);
  if (match === null)
    return null;
  const day = match[1]!;
  const rotation = match[2] === undefined ? 0 : Number(match[2]);
  if (!Number.isSafeInteger(rotation) || rotation < 0 || rotation > 100_000)
    return null;
  return { day, rotation };
}

function lstatOrNullSync(path: string) {
  try {
    return lstatSync(path);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null;
    throw error;
  }
}

async function lstatOrNull(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null;
    throw error;
  }
}

/** 校验/创建 `.runtime` 目录（同步），任何符号链接或非目录都拒绝。 */
function ensureRuntimeDirSync(root: string): { realRoot: string; dir: string } {
  if (typeof root !== 'string' || root.trim() === '')
    throw new TypeError('记忆根目录无效');
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      throw new RuntimeStoreError('containment', '记忆根目录不存在');
    throw error;
  }
  const candidate = resolve(realRoot, RUNTIME_DIR);
  if (!isWithin(realRoot, candidate) || candidate === realRoot)
    throw new RuntimeStoreError('containment', '运行期目录越出记忆根目录');
  let info = lstatOrNullSync(candidate);
  if (info === null) {
    try {
      mkdirSync(candidate);
    }
    catch (error) {
      if (errorCode(error) !== 'EEXIST')
        throw error;
    }
    info = lstatOrNullSync(candidate);
  }
  if (info === null)
    throw new RuntimeStoreError('containment', '运行期目录不可用');
  if (info.isSymbolicLink())
    throw new RuntimeStoreError('symlink', '拒绝符号链接：.runtime');
  if (!info.isDirectory())
    throw new RuntimeStoreError('not-directory', '.runtime 不是目录');
  const dir = realpathSync(candidate);
  if (!isWithin(realRoot, dir) || dir === realRoot)
    throw new RuntimeStoreError('containment', '运行期目录越出记忆根目录');
  return { realRoot, dir };
}

/** 读取校验 `.runtime` 目录（不创建）；不存在返回 null，符号链接/非目录直接拒绝。 */
async function inspectRuntimeDir(root: string): Promise<{ realRoot: string; dir: string } | null> {
  if (typeof root !== 'string' || root.trim() === '')
    throw new TypeError('记忆根目录无效');
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null;
    throw error;
  }
  const candidate = resolve(realRoot, RUNTIME_DIR);
  if (!isWithin(realRoot, candidate) || candidate === realRoot)
    throw new RuntimeStoreError('containment', '运行期目录越出记忆根目录');
  const info = await lstatOrNull(candidate);
  if (info === null)
    return null;
  if (info.isSymbolicLink())
    throw new RuntimeStoreError('symlink', '拒绝符号链接：.runtime');
  if (!info.isDirectory())
    throw new RuntimeStoreError('not-directory', '.runtime 不是目录');
  const dir = await realpath(candidate);
  if (!isWithin(realRoot, dir) || dir === realRoot)
    throw new RuntimeStoreError('containment', '运行期目录越出记忆根目录');
  return { realRoot, dir };
}

function assertRegularTargetSync(path: string) {
  const info = lstatOrNullSync(path);
  if (info === null)
    return null;
  if (info.isSymbolicLink())
    throw new RuntimeStoreError('symlink', '拒绝写入符号链接目标');
  if (!info.isFile())
    throw new RuntimeStoreError('not-file', '运行期目标不是普通文件');
  return info;
}

/** 轮转序号：1 是最早滚出的旧文件，递增代表更新；基础文件(0)始终最新。 */
function rotationRank(rotation: number): number {
  return rotation === 0 ? Number.MAX_SAFE_INTEGER : rotation;
}

function cleanupFilesSync(dir: string, policy: RuntimeStorePolicy, now: Date): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return;
    throw error;
  }
  const cutoffDay = utcDay(new Date(now.getTime() - policy.retentionDays * 86_400_000));
  const kept: RuntimeFile[] = [];
  for (const name of names) {
    const parsed = parseFileName(policy, name);
    if (parsed === null)
      continue;
    const path = join(dir, name);
    // 清理阶段也绝不跟随符号链接：链接既不算容量也不删除目标。
    const info = lstatOrNullSync(path);
    if (info === null || info.isSymbolicLink() || !info.isFile())
      continue;
    if (parsed.day < cutoffDay) {
      try { unlinkSync(path); } catch { /* 清理尽力而为 */ }
      continue;
    }
    kept.push({ name, path, day: parsed.day, rotation: parsed.rotation, size: info.size });
  }
  let total = kept.reduce((sum, file) => sum + file.size, 0);
  if (total <= policy.maxTotalBytes)
    return;
  // 最旧：日期更早；同日轮转序号小的是更早滚出的旧文件（.1 → .2 → …），基础文件最新。
  const oldestFirst = [...kept].sort((left, right) => {
    if (left.day !== right.day)
      return left.day < right.day ? -1 : 1;
    return rotationRank(left.rotation) - rotationRank(right.rotation);
  });
  const newest = oldestFirst[oldestFirst.length - 1];
  for (const file of oldestFirst) {
    if (total <= policy.maxTotalBytes)
      break;
    // 至少保留最新一个文件，避免清空当前正在写的日志。
    if (file === newest)
      break;
    try { unlinkSync(file.path); } catch { /* ignore */ }
    total -= file.size;
  }
}

function appendOnceSync(root: string, policy: RuntimeStorePolicy, record: unknown, now: Date): void {
  const { realRoot, dir } = ensureRuntimeDirSync(root);
  let line: string;
  try {
    line = `${JSON.stringify(record)}\n`;
  }
  catch {
    throw new TypeError('运行期记录无法序列化为 JSON');
  }
  const bytes = Buffer.byteLength(line, 'utf8');
  const day = utcDay(now);
  const baseName = `${policy.prefix}-${day}.jsonl`;
  const basePath = join(dir, baseName);
  if (!isWithin(realRoot, basePath))
    throw new RuntimeStoreError('containment', '运行期文件越出记忆根目录');
  const existing = assertRegularTargetSync(basePath);
  if (existing !== null && Number(existing.size) > 0 && Number(existing.size) + bytes > policy.maxFileBytes) {
    // 轮转：找到第一个未占用的序号（.1/.2/...）；已有轮转文件不覆盖。
    for (let rotation = 1; rotation <= 100_000; rotation += 1) {
      const rotatedPath = join(dir, `${policy.prefix}-${day}.${rotation}.jsonl`);
      if (!isWithin(realRoot, rotatedPath))
        throw new RuntimeStoreError('containment', '轮转文件越出记忆根目录');
      if (lstatOrNullSync(rotatedPath) !== null)
        continue;
      try {
        renameSync(basePath, rotatedPath);
      }
      catch (error) {
        if (errorCode(error) !== 'ENOENT')
          throw error;
      }
      break;
    }
  }
  // 追加前再次确认基础文件不是符号链接。
  assertRegularTargetSync(basePath);
  const fd = openSync(basePath, 'a');
  try {
    writeSync(fd, line, null, 'utf8');
  }
  finally {
    closeSync(fd);
  }
  // 写入后复核真实路径仍在根内。
  const realTarget = realpathSync(basePath);
  if (!isWithin(realRoot, realTarget))
    throw new RuntimeStoreError('containment', '运行期文件真实路径越出记忆根目录');
  cleanupFilesSync(dir, policy, now);
}

/**
 * 追加一条记录（同步落盘 + 有界重试，返回 Promise 以保持异步调用风格）。
 * 调用方若要隔离失败，需要自行 try/catch（logRuntimeEvent 等已包好）。
 */
export async function appendRuntimeRecord(
  root: string,
  policy: RuntimeStorePolicy,
  record: unknown,
  options: { readonly now?: Date; readonly retries?: number } = {},
): Promise<void> {
  assertPolicy(policy);
  const now = options.now instanceof Date && Number.isFinite(options.now.getTime()) ? options.now : new Date();
  const retries = Number.isSafeInteger(options.retries) ? Math.max(0, Math.min(MAX_APPEND_RETRIES, options.retries!)) : MAX_APPEND_RETRIES;
  let attempt = 0;
  for (;;) {
    try {
      appendOnceSync(root, policy, record, now);
      return;
    }
    catch (error) {
      const code = errorCode(error);
      if (attempt >= retries || code === undefined || !RETRYABLE.has(code))
        throw error;
      attempt += 1;
    }
  }
}

/** 兼容占位：同步追加没有悬空排队写入，读取前无需等待。 */
export async function flushRuntimeWrites(
  _root: string,
  _policy: Pick<RuntimeStorePolicy, 'prefix'>,
): Promise<void> {
  // 追加在调用返回前已同步落盘。
}

export interface LoadedRuntimeRecord {
  readonly value: unknown;
  readonly file: string;
  readonly line: number;
}

export interface RuntimeRecordsLoad {
  readonly records: readonly LoadedRuntimeRecord[];
  readonly skipped: number;
  readonly files: readonly string[];
}

function compareFilesChronological(left: RuntimeFile, right: RuntimeFile): number {
  if (left.day !== right.day)
    return left.day < right.day ? -1 : 1;
  // 同日：轮转序号小的是更早滚出的旧文件（.1 → .2 → …），基础文件(0)最新。
  return rotationRank(left.rotation) - rotationRank(right.rotation);
}

/**
 * 读取 `.runtime/<prefix>-*.jsonl` 的全部可解析记录（按日期/轮转从旧到新）。
 * `.runtime` 缺失 → 空结果；符号链接目录/文件一律拒绝或跳过；坏行只计数不抛错。
 */
export async function readRuntimeRecords(
  root: string,
  policy: RuntimeStorePolicy,
): Promise<RuntimeRecordsLoad> {
  assertPolicy(policy);
  const inspected = await inspectRuntimeDir(root);
  if (inspected === null)
    return { records: [], skipped: 0, files: [] };
  const { dir } = inspected;
  let names: string[];
  try {
    names = await readdir(dir);
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return { records: [], skipped: 0, files: [] };
    throw error;
  }
  const files: RuntimeFile[] = [];
  for (const name of names) {
    const parsed = parseFileName(policy, name);
    if (parsed === null)
      continue;
    const path = join(dir, name);
    const info = await lstatOrNull(path);
    if (info === null)
      continue;
    // 不跟随符号链接，也不读非普通文件。
    if (info.isSymbolicLink() || !info.isFile())
      continue;
    files.push({ name, path, day: parsed.day, rotation: parsed.rotation, size: Number(info.size) });
  }
  files.sort(compareFilesChronological);
  const records: LoadedRuntimeRecord[] = [];
  let skipped = 0;
  for (const file of files) {
    let text: string;
    try {
      text = await readFile(file.path, 'utf8');
    }
    catch (error) {
      if (errorCode(error) === 'ENOENT')
        continue;
      throw error;
    }
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index]!;
      if (raw.trim() === '')
        continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      }
      catch {
        skipped += 1;
        continue;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        skipped += 1;
        continue;
      }
      records.push({ value: parsed, file: file.name, line: index });
    }
  }
  return { records, skipped, files: files.map(file => file.name) };
}

/** 供测试/清理脚本使用：显式按保留期清理当前前缀文件。 */
export async function pruneRuntimeFiles(
  root: string,
  policy: RuntimeStorePolicy,
  now: Date = new Date(),
): Promise<void> {
  assertPolicy(policy);
  const inspected = await inspectRuntimeDir(root);
  if (inspected === null)
    return;
  cleanupFilesSync(inspected.dir, policy, now);
}
