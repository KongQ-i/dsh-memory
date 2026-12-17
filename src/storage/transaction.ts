/**
 * 事务执行与崩溃恢复（M2）。
 *
 * 顺序：prepared（写 `.txn/<stem>.jsonl` + `.meta`）→ 按 sequence 应用 → 写 `.done`
 * → 推进 cursor → 清理 `.done` / `.jsonl` / `.meta`。
 * 恢复复用 `decideReplay` / `decideFinalization`：已应用的行跳过，仍是旧内容的应用，
 * 两者都不符的转人工并保留 journal，绝不覆盖未知内容。
 *
 * 0.7.2 修复：
 *   - 先删 `.done` 再删 journal，崩溃不会留下孤儿 `.done`；
 *   - `recoverTransactions` 扫描孤儿 `.done` 并推进 cursor 后清理；
 *   - `runId` 存进 `.meta`，不再把 decodeURIComponent(stem) 当成 runId；
 *   - stem / cursor 的 hour 一律校验并归一到 UTC 整点，避免粒度混用。
 *
 * 1.3.8 修复：
 *   - `.txn` 文件名追加 runId 段（`<hour>#<version>#<runId>`）：同小时同版本的两次
 *     `prepareTransaction` 以前必然重名，上一轮未应用的 journal 被覆盖后永久丢失；
 *     `parseTransactionStem` 同时认旧格式（没有 runId 段）。
 *   - `.meta` 落 `advanceCursor`，`recoverTransactions` 按它决定是否推进归档 cursor：
 *     以前恢复时一律 `commitTransaction`（缺省推进），memory_remember / 导入产生的事务
 *     会把 cursor 推到它的 hour，那一小时的整轮归档被永久跳过。字段缺失时保守按 false。
 *
 * 2.1.3 修复：
 *   - 同一小时重试复用同一 runId（reclaim-<hour> / consolidate-<hour> / <hour>#scheduler）时，
 *     旧的未决 `.jsonl` / `.meta` 会被同名原子覆盖，停在 reconcile 的人工凭据丢失。
 *     `prepareTransaction` 现在以独占 `.claim` 抢占 stem，发现该 stem 已有任何事务文件时
 *     改用 `@1`、`@2`… 后缀；`commitTransaction` 仍接收同一个 transaction 对象提交到实际
 *     prepare 出来的 stem，恢复则按目录里的真实 stem 逐条处理。`parseTransactionStem`
 *     会把后缀剥掉，runId 仍然是原始值。
 *
 * 未实现：fsync 到目录项、跨进程并发保护（调用方需先用 storage/lock.ts 取锁）。
 */
import { access, open, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { UtcInstant } from '../contracts.ts';
import type { JournalOperation, PreparedTransaction } from '../core/journal.ts';
import { decideFinalization, decideReplay, transactionFileStem } from '../core/journal.ts';
import { archiveHour, epochMillis } from '../core/time.ts';
import { validatePathSegment } from '../core/validation.ts';
import { writeFileAtomic } from './atomic.ts';
import { appendFileWithin, mkdirWithinRealRoot, resolveWithinRealRoot, writeFileAtomicWithin } from './containment.ts';
import { settleDrainedShards } from './hits.ts';

export interface TransactionPaths {
  readonly root: string;
}

export interface ApplyOutcome {
  readonly status: 'applied' | 'reconcile';
  readonly reconciled: string | null;
  readonly written: number;
  readonly skipped: number;
}

export interface RecoveryReport {
  readonly recovered: readonly string[];
  readonly completed: readonly string[];
  readonly reconciled: readonly {
    readonly stem: string;
    readonly target: string;
  }[];
}

export interface StoredTransaction {
  readonly hour: UtcInstant;
  readonly archiveVersion: string;
  readonly stem: string;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function txnDir(root: string): string {
  return join(root, '.txn');
}

function journalPath(root: string, stem: string): string {
  return join(txnDir(root), `${stem}.jsonl`);
}

function donePath(root: string, stem: string): string {
  return join(txnDir(root), `${stem}.done`);
}

function metaPath(root: string, stem: string): string {
  return join(txnDir(root), `${stem}.meta`);
}

function claimPath(root: string, stem: string): string {
  return join(txnDir(root), `${stem}.claim`);
}

function cursorPath(root: string): string {
  return join(root, 'cursor.json');
}

/** 只有小时归档会写这份报告，用它反推「这条事务是不是归档」。 */
const DECAY_REPORT = 'decay-report.md';

/**
 * 重名保护后缀 `@<n>`。base 与 runId 都经过 encodeURIComponent，其中的 `@` 会编码成
 * `%40`，所以文件名末尾裸的 `@数字` 只可能是本文件追加的后缀。
 */
const STEM_SUFFIX = /@([1-9]\d*)$/;

/** 已 prepare、尚未提交的事务对象 → 实际写入的 stem（按 root 区分）。 */
const preparedStems = new WeakMap<PreparedTransaction, Map<string, string>>();

export function parseTransactionStem(stem: string): {
  hour: UtcInstant;
  archiveVersion: string;
  /** 新格式文件名第三段带的 runId；旧格式没有这一段。 */
  runId?: string;
} {
  // 重名保护后缀不参与语义解析：hour / version / runId 与首次 prepare 时完全一致。
  const suffix = STEM_SUFFIX.exec(stem);
  const core = suffix === null ? stem : stem.slice(0, suffix.index);
  // 旧格式 `<hour>#<version>`：整串一个 encodeURIComponent，文件名里没有裸 `#`。
  // 新格式在它后面追加一段 `#<encodeURIComponent(runId)>`，于是只有两段裸 `#` 分隔。
  const segments = core.split('#');
  const base = decodeURIComponent(segments[0] as string);
  const index = base.indexOf('#');
  if (index <= 0)
    throw new TypeError('事务文件名缺少版本分隔符');
  const hour = base.slice(0, index);
  const archiveVersion = base.slice(index + 1);
  epochMillis(hour);
  validatePathSegment(archiveVersion);
  const parsed = { hour: archiveHour(hour), archiveVersion };
  if (segments.length === 1)
    return parsed;
  // runId 单独编码；万一将来有未编码的 `#`（或旧版别的写法），把多出来的段拼回去。
  return { ...parsed, runId: decodeURIComponent(segments.slice(1).join('#')) };
}

/**
 * 事务文件名：`<hour>#<version>` 之后追加 runId 段。
 *
 * 旧格式只有 `<hour>#<version>`，同小时同版本必然重名：上一轮未应用的 journal
 * 会被下一轮 prepareTransaction 同名覆盖，崩溃恢复再也看不到它（已实测丢数据）。
 */
export function stemOf(transaction: PreparedTransaction): string {
  const base = transactionFileStem(archiveHour(transaction.hour), transaction.archiveVersion);
  const runId = typeof transaction.runId === 'string' ? transaction.runId : '';
  if (runId === '')
    return base;
  // runId 单独编码：归档 runId 含 `:`（`<hour>#scheduler`），整段合并编码会让
  // parseTransactionStem 切不开版本段与 runId 段。
  return `${base}#${encodeURIComponent(runId)}`;
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return null;
    throw error;
  }
}

export async function readCursorHour(root: string): Promise<UtcInstant | null> {
  const text = await readIfExists(cursorPath(root));
  if (text === null)
    return null;
  let data: { last_hour?: unknown } | null;
  try {
    data = JSON.parse(text) as { last_hour?: unknown } | null;
  }
  catch {
    throw new TypeError('cursor.json 不是合法 JSON');
  }
  const hour = data?.last_hour;
  if (typeof hour !== 'string')
    throw new TypeError('cursor.json 缺少 last_hour');
  return archiveHour(hour);
}

export async function advanceCursor(root: string, hour: UtcInstant): Promise<boolean> {
  const target = archiveHour(hour);
  const current = await readCursorHour(root);
  if (current !== null && epochMillis(current) >= epochMillis(target))
    return false;
  await writeFileAtomicWithin(root, 'cursor.json', `${JSON.stringify({ last_hour: target })}\n`);
  return true;
}

/**
 * 把 cursor 强制写回指定整点。
 *
 * 只用于自愈：1.3.6 及更早里 memory_remember 会把 cursor 推到「现在」，
 * 于是它比最后一个已结束整点还晚，`advanceCursor` 的单调性又拒绝回退，
 * 归档链路就此冻结。这里由调度器在检测到污染时调用一次。
 */
export async function resetCursor(root: string, hour: UtcInstant): Promise<UtcInstant> {
  const target = archiveHour(hour);
  await writeFileAtomicWithin(root, 'cursor.json', `${JSON.stringify({ last_hour: target })}\n`);
  return target;
}

/**
 * `advanceCursor` 决定这条事务在崩溃恢复时要不要推进归档 cursor。
 *
 * 小时归档 true（不推进会重跑该小时、命中被重复消费）；
 * memory_remember / 导入 false（推进会让那一小时的归档被永久跳过）。
 * 调用方这几处不能改，所以缺省按事务形状判定：只有归档会写 decay-report.md。
 * 显式传 `options.advanceCursor` 可以覆盖。
 */
export async function prepareTransaction(
  root: string,
  transaction: PreparedTransaction,
  options: { advanceCursor?: boolean } = {},
): Promise<string> {
  const baseStem = stemOf(transaction);
  await mkdirWithinRealRoot(root, '.txn');
  const lines = [...transaction.operations]
    .sort((left, right) => left.sequence - right.sequence)
    .map(operation => JSON.stringify(operation))
    .join('\n');
  const advanceCursor = typeof options.advanceCursor === 'boolean'
    ? options.advanceCursor
    : transaction.operations.some(operation => operation.target === DECAY_REPORT);
  const meta = `${JSON.stringify({
    runId: transaction.runId, hour: archiveHour(transaction.hour),
    archiveVersion: transaction.archiveVersion, advanceCursor,
  })}\n`;
  // 正常单次路径：baseStem 空闲时直接用它，文件名与旧版本完全一致。
  // 只有发现同 stem 的 journal / meta / done / 正在写入的占位时才追加 `@1`、`@2`…
  for (let attempt = 0; ; attempt += 1) {
    const stem = attempt === 0 ? baseStem : `${baseStem}@${attempt}`;
    if (!await claimStem(root, stem))
      continue;
    try {
      await writeFileAtomicWithin(root, `.txn/${stem}.jsonl`, `${lines}\n`);
      await writeFileAtomicWithin(root, `.txn/${stem}.meta`, meta);
      // 提交方只拿得到 transaction 对象（调用方忽略 prepareTransaction 的返回值），
      // 在这里记住实际 stem；恢复不依赖这份内存映射，而是按目录里的真实文件名处理。
      let byRoot = preparedStems.get(transaction);
      if (byRoot === undefined) {
        byRoot = new Map();
        preparedStems.set(transaction, byRoot);
      }
      byRoot.set(root, stem);
      return stem;
    }
    finally {
      // 占位只为挡住同一时刻的另一个 prepare；成功后由 journal/meta 本身表示占用。
      await rm(claimPath(root, stem), { force: true }).catch(() => undefined);
    }
  }
}

export interface ApplyTransactionOptions {
  /** 每次落盘前复核锁仍由自己持有；锁丢失（心跳失败/被抢占）时立即停止后续写入。 */
  readonly assertHeld?: () => Promise<void>;
}

async function recordReconcileEvidence(root: string, runId: string, target: string): Promise<void> {
  try {
    await appendFileWithin(root, 'reconcile.log', `${new Date().toISOString()} ${runId} ${target}\n`);
  }
  catch {
    // 留证写不进去不能掩盖原始结果；调用方已收到 reconcile 状态。
  }
}

export async function applyTransaction(
  root: string,
  transaction: PreparedTransaction,
  options: ApplyTransactionOptions = {},
): Promise<ApplyOutcome> {
  let written = 0;
  let skipped = 0;
  const ordered = [...transaction.operations].sort((left, right) => left.sequence - right.sequence);
  // 1) 全量只读预检：先把所有目标的当前哈希与前置条件核对完。
  //    任何一处已经不等于 before/after（被其他写者改过）就在动第一个文件之前转人工，
  //    不再出现「前 N 个文件已写、第 N+1 个发现冲突」的半落盘。
  const prepared: { operation: JournalOperation; absolute: string; current: string | null; apply: boolean }[] = [];
  for (const operation of ordered) {
    const absolute = await resolveWithinRealRoot(root, operation.target);
    const current = await readIfExists(absolute);
    const decision = decideReplay(operation, current);
    if (decision.kind === 'skip') {
      prepared.push({ operation, absolute, current, apply: false });
      continue;
    }
    if (decision.kind === 'reconcile') {
      await recordReconcileEvidence(root, transaction.runId, decision.target);
      return { status: 'reconcile', reconciled: decision.target, written: 0, skipped: 0 };
    }
    if (decision.operation.payload === null)
      throw new TypeError('事务不支持删除，payload 不得为空');
    prepared.push({ operation, absolute, current, apply: true });
  }
  // 2) 逐个原子替换；中途 I/O 失败按本次预检读到的旧内容逆序回滚已写文件。
  const applied: { absolute: string; before: string | null }[] = [];
  try {
    for (const item of prepared) {
      await options.assertHeld?.();
      if (!item.apply) {
        skipped += 1;
        continue;
      }
      await writeFileAtomic(item.absolute, item.operation.payload as string);
      applied.push({ absolute: item.absolute, before: item.current });
      written += 1;
    }
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // 锁丢失时不回滚：可能已有新持有者开始写这些文件，回滚会覆盖对方的新内容。
    if (/归档锁/.test(message)) {
      await recordReconcileEvidence(root, transaction.runId, `lock-lost: ${message}`);
      throw error;
    }
    const rollbackFailures: string[] = [];
    for (const item of [...applied].reverse()) {
      try {
        if (item.before === null)
          await rm(item.absolute, { force: true });
        else
          await writeFileAtomic(item.absolute, item.before);
      }
      catch {
        rollbackFailures.push(item.absolute);
      }
    }
    if (rollbackFailures.length > 0) {
      await recordReconcileEvidence(root, transaction.runId, `rollback-incomplete: ${message}`);
      throw new Error(
        `事务写入失败且回滚不完整（${rollbackFailures.length} 个文件需人工处理）：${message}`,
      );
    }
    await recordReconcileEvidence(root, transaction.runId, `apply-failed-rolled-back: ${message}`);
    throw error;
  }
  return { status: 'applied', reconciled: null, written, skipped };
}

/**
 * 普通写入口在规划前先恢复本根任何未决 `.txn`（M5a）：
 * 同进程上次中途失败后继续服务时，不能在「半应用」状态上继续叠加新事务。
 * 若有需要人工的 reconcile 证据，直接拒绝继续写而不是覆盖未知内容。
 */
export async function recoverBeforeWrite(root: string): Promise<RecoveryReport> {
  const report = await recoverTransactions(root);
  if (report.reconciled.length > 0) {
    const targets = [...new Set(report.reconciled.map(item => item.target))].join('、');
    throw new Error(`存在待人工处理的事务冲突（${targets}），已暂停写入；请先核对 reconcile 证据`);
  }
  return report;
}

/** 清理顺序：先删提交标记，再删日志，最后删元数据。崩溃点始终可恢复。 */
async function removeTransactionArtifacts(root: string, stem: string): Promise<void> {
  await rm(donePath(root, stem), { force: true });
  await rm(journalPath(root, stem), { force: true });
  await rm(metaPath(root, stem), { force: true });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return false;
    throw error;
  }
}

/**
 * 独占创建一个 stem 的 `.claim` 占位，并确认它没有任何遗留事务文件。
 *
 * 仅用「先 exists 再写」会在两个并发 prepare 之间留下 TOCTOU 窗口，同名原子写依然
 * 可能覆盖。这里用 `open(..., 'wx')` 原子抢占：拿到占位后复查 journal/meta/done，
 * 若已有旧事务文件就释放占位并让调用方换下一个后缀。占位在 prepare 返回前删除，
 * `.txn` 里最终仍只有 `.jsonl` + `.meta` 两件套。
 */
async function claimStem(root: string, stem: string): Promise<boolean> {
  const claim = claimPath(root, stem);
  const handle = await open(claim, 'wx').catch((error: unknown) => {
    if (errorCode(error) === 'EEXIST')
      return null;
    throw error;
  });
  if (handle === null)
    return false;
  try {
    await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
    await handle.close();
  }
  catch (error) {
    await handle.close().catch(() => undefined);
    await rm(claim, { force: true }).catch(() => undefined);
    throw error;
  }
  try {
    for (const path of [journalPath(root, stem), metaPath(root, stem), donePath(root, stem)]) {
      if (await pathExists(path)) {
        await rm(claim, { force: true }).catch(() => undefined);
        return false;
      }
    }
  }
  catch (error) {
    await rm(claim, { force: true }).catch(() => undefined);
    throw error;
  }
  return true;
}

function isRetryStem(stem: string, base: string): boolean {
  return stem.startsWith(`${base}@`) && /^[1-9]\d*$/.test(stem.slice(base.length + 1));
}

function retryNumber(stem: string, base: string): number {
  return stem === base ? 0 : Number(stem.slice(base.length + 1));
}

/** 目录里同一签名的未清理 stem（base 与后缀），按后缀序号升序。 */
async function pendingStemsFor(root: string, base: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(txnDir(root));
  }
  catch (error) {
    if (errorCode(error) === 'ENOENT')
      return [];
    throw error;
  }
  const stems = new Set<string>();
  for (const name of names) {
    let stem: string | null = null;
    for (const extension of ['.jsonl', '.meta', '.done']) {
      if (name.endsWith(extension)) {
        stem = name.slice(0, -extension.length);
        break;
      }
    }
    if (stem === null)
      continue;
    if (stem === base || isRetryStem(stem, base))
      stems.add(stem);
  }
  return [...stems].sort((left, right) => retryNumber(left, base) - retryNumber(right, base));
}

/**
 * 提交落点：
 *   1. 优先用 prepareTransaction 记下的实际 stem（调用方传回同一个对象即可）；
 *   2. 没有内存映射（例如对象被复制）时，从 `.txn` 里挑同一签名最新的未清理 stem，
 *      这样旧 base 还停着时也不会把新事务的提交误记到旧 journal 上。
 */
async function resolveCommitStem(root: string, transaction: PreparedTransaction): Promise<string> {
  const recorded = preparedStems.get(transaction)?.get(root);
  if (recorded !== undefined)
    return recorded;
  const base = stemOf(transaction);
  const candidates = await pendingStemsFor(root, base);
  return candidates[candidates.length - 1] ?? base;
}

async function commitAtStem(
  root: string,
  stem: string,
  transaction: PreparedTransaction,
  committedAt: UtcInstant,
  options: { advanceCursor?: boolean; assertHeld?: () => Promise<void> } = {},
): Promise<void> {
  const hour = archiveHour(transaction.hour);
  await options.assertHeld?.();
  await writeFileAtomicWithin(root, `.txn/${stem}.done`, `${JSON.stringify({
    runId: transaction.runId, hour, committedAt,
  })}\n`);
  if (options.advanceCursor !== false) {
    await options.assertHeld?.();
    await advanceCursor(root, hour);
  }
  await removeTransactionArtifacts(root, stem);
}

/**
 * 提交事务。
 *
 * `advanceCursor` 默认 true（小时归档）：cursor 表示「已归档到哪个整点」，
 * 调度器从 cursor+1h 起算。若每次 memory_remember / 导入都推进 cursor，
 * 那一小时的归档会被永久跳过，命中分片永不消费。
 * 因此非归档写入必须传 `advanceCursor: false`。
 *
 * stem 不一定是 stemOf(transaction)：同签名重试时 prepareTransaction 会改用带
 * `@n` 后缀的唯一 stem，这里按实际 prepare 的记录提交，绝不误伤旧 journal。
 */
export async function commitTransaction(
  root: string,
  transaction: PreparedTransaction,
  committedAt: UtcInstant,
  options: { advanceCursor?: boolean; assertHeld?: () => Promise<void> } = {},
): Promise<void> {
  const stem = await resolveCommitStem(root, transaction);
  await commitAtStem(root, stem, transaction, committedAt, options);
  const byRoot = preparedStems.get(transaction);
  if (byRoot !== undefined) {
    byRoot.delete(root);
    if (byRoot.size === 0)
      preparedStems.delete(transaction);
  }
}

/**
 * 读 `.meta`。解析失败按「没有元数据」处理（一份坏元数据不该让恢复整体失败），
 * 但保留 `advanceCursor` 的三态：true / false / undefined（旧格式没有这个字段）。
 */
async function readMeta(
  root: string,
  stem: string,
): Promise<{ runId: string | null; advanceCursor: boolean | undefined } | null> {
  const text = await readIfExists(metaPath(root, stem));
  if (text === null)
    return null;
  try {
    const parsed = JSON.parse(text) as { runId?: unknown; advanceCursor?: unknown } | null;
    if (typeof parsed !== 'object' || parsed === null)
      return null;
    const runId = typeof parsed.runId === 'string' && parsed.runId !== '' ? parsed.runId : null;
    const advanceCursor = parsed.advanceCursor === true
      ? true
      : (parsed.advanceCursor === false ? false : undefined);
    return { runId, advanceCursor };
  }
  catch {
    return null;
  }
}

async function readJournal(
  root: string,
  stem: string,
  hour: UtcInstant,
  archiveVersion: string,
  runIdHint: string | undefined,
): Promise<PreparedTransaction & { readonly advanceCursor: boolean }> {
  const meta = await readMeta(root, stem);
  // 新格式的 runId 就在文件名的第三段；旧格式没有，退回 .meta，再退回「hour#version」。
  const runId = meta?.runId ?? runIdHint ?? `${hour}#${archiveVersion}`;
  const text = await readFile(journalPath(root, stem), 'utf8');
  const operations: JournalOperation[] = [];
  text.split('\n').forEach((raw, position) => {
    const line = raw.trim();
    if (line === '')
      return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    }
    catch {
      throw new TypeError(`事务日志第 ${position + 1} 行不是合法 JSON`);
    }
    operations.push(parsed as JournalOperation);
  });
  // 字段缺失时保守按 false：不推进 cursor，让调度器的补跑逻辑处理该小时。
  return {
    runId,
    hour,
    archiveVersion,
    operations: operations.sort((left, right) => left.sequence - right.sequence),
    advanceCursor: meta?.advanceCursor === true,
  };
}

export async function recoverTransactions(root: string): Promise<RecoveryReport> {
  const recovered: string[] = [];
  const completed: string[] = [];
  const reconciled: { stem: string; target: string }[] = [];
  let names: string[] = [];
  try {
    names = await readdir(txnDir(root));
  }
  catch (error) {
    if (errorCode(error) !== 'ENOENT')
      throw error;
  }
  const journals = new Set(names.filter(name => name.endsWith('.jsonl')).map(name => name.slice(0, -'.jsonl'.length)));
  // 孤儿 .done：日志已清但提交标记残留。推进 cursor 后清理，避免下次启动反复扫描。
  // 旧格式的 .done 一定没有 .meta，保持「推进」以兼容老库；有 .meta 的按它的 advanceCursor 决定，
  // 否则一个已提交的 memory_remember 事务会把 cursor 推错、跳过那一小时的归档。
  for (const name of names.filter(name => name.endsWith('.done'))) {
    const stem = name.slice(0, -'.done'.length);
    if (journals.has(stem))
      continue;
    try {
      const { hour } = parseTransactionStem(stem);
      const meta = await readMeta(root, stem);
      if (meta === null || meta.advanceCursor === true)
        await advanceCursor(root, hour);
      await removeTransactionArtifacts(root, stem);
      completed.push(stem);
    }
    catch (error) {
      reconciled.push({ stem, target: `invalid-done: ${error instanceof Error ? error.message : '未知'}` });
    }
  }
  for (const stem of [...journals].sort()) {
    let hour: UtcInstant;
    let archiveVersion: string;
    let stemRunId: string | undefined;
    try {
      ({ hour, archiveVersion, runId: stemRunId } = parseTransactionStem(stem));
    }
    catch (error) {
      reconciled.push({ stem, target: `invalid-stem: ${error instanceof Error ? error.message : '未知'}` });
      continue;
    }
    const committed = names.includes(`${stem}.done`);
    const decision = decideFinalization(committed, hour, await readCursorHour(root));
    const meta = await readMeta(root, stem);
    if (decision === 'complete') {
      await removeTransactionArtifacts(root, stem);
      completed.push(stem);
      continue;
    }
    if (decision === 'advance-cursor') {
      // 旧格式没有 .meta：按归档遗留（或已提交的归档）处理，推进 cursor，
      // 否则已提交小时的 cursor 永远停在旧位置，会被后续补跑重放。
      // 新格式按 .meta 的 advanceCursor：只有显式 false（remember/导入/整合）才不推进。
      if (meta === null || meta.advanceCursor === true)
        await advanceCursor(root, hour);
      await removeTransactionArtifacts(root, stem);
      completed.push(stem);
      continue;
    }
    const transaction = await readJournal(root, stem, hour, archiveVersion, stemRunId);
    const outcome = await applyTransaction(root, transaction);
    if (outcome.status === 'reconcile') {
      reconciled.push({ stem, target: outcome.reconciled ?? '' });
      continue;
    }
    // 非归档事务（memory_remember / 导入）不得推进 cursor：那会让该小时的整轮归档被永远跳过。
    // 必须按目录里的真实 stem 提交；后缀重试的事务用 stemOf(transaction) 会落到旧 base 上。
    await commitAtStem(root, stem, transaction, new Date().toISOString(), {
      advanceCursor: transaction.advanceCursor === true,
    });
    // 旧版本可能用非整点 hour 命名；归一后 stem 会变，需额外清掉原始名字的残留。
    await removeTransactionArtifacts(root, stem);
    recovered.push(stem);
  }
  // 已提交归档但分片尚未搬移（崩在提交与搬移之间）：按消费账本幂等补搬，绝不重复强化。
  try {
    await settleDrainedShards(root);
  }
  catch {
    // 补搬移失败不影响恢复结果；残留账目留给下一次归档/恢复继续补。
  }
  return { recovered, completed, reconciled };
}
