/**
 * 真回收站（2.6.0）。
 *
 * 所有从活跃库移除条目的通道（自然到期、容量回收、冷区回收、手工回收、相似整合）
 * 统一先把完整可恢复数据写入受管的 `<root>/trash/trash.json`，再在同一事务里
 * 从 INDEX / 正文移除。回收站条目不在 INDEX 中，不占活跃容量。
 *
 * 存储形态：单个受管 JSON 文件（`trash/trash.json`）。选择单文件而不是每条一个文件，
 * 是为了让移入 / 恢复 / 彻底清除都能复用现有 `storage/transaction.ts` 的
 * prepare → apply（失败回滚）→ commit（崩溃恢复重放）机制，无需删除文件的多步操作；
 * 备份 / 恢复 / 迁移只需把 `trash/trash.json` 当作一个受管文件一致处理。
 *
 * 保留期：条目满 `trash_days`（默认 30 天）后才由 `purgeExpiredTrash`（由 retention
 * 调用）永久清除，并逐条写 `trash-purged` 审计；恢复 / 手动彻底清除同样逐条审计。
 * 审计只含动作、时间、id、主题、原因/来源，不含正文。
 */
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from "../config.js";
import { hashContent } from "../core/journal.js";
import { archiveHour, epochMillis } from "../core/time.js";
import { validatePathSegment } from "../core/validation.js";
import { readBodyState } from "./bodies.js";
import { mkdirWithinRealRoot, resolveWithinRealRoot } from "./containment.js";
import { parseBodyDocument, parseIndexTable, serializeBodyLine, serializeIndexTable } from "./format.js";
import { isLockBusyError, withArchiveLock } from "./lock.js";
import { assertRootWritable, isWithin } from "./paths.js";
import { applyTransaction, commitTransaction, prepareTransaction, recoverBeforeWrite } from "./transaction.js";
export const TRASH_DIR = 'trash';
export const TRASH_STORE = 'trash/trash.json';
const DAY_MS = 86_400_000;
const TRASH_REASONS = ['natural', 'capacity', 'faded-trim', 'reclaim', 'consolidated'];
/**
 * 回收站操作的明确错误：`code` 稳定可分支，`id` / `detail` 带诊断信息。
 * 所有错误都发生在任何写入之前，或已由事务回滚，不会留下半状态。
 */
export class TrashError extends Error {
    code;
    id;
    detail;
    constructor(code, message, extra = {}) {
        super(message);
        this.name = 'TrashError';
        this.code = code;
        this.id = extra.id ?? null;
        this.detail = Object.freeze({ ...(extra.detail ?? {}) });
    }
}
export function isTrashError(error) {
    return error instanceof TrashError;
}
const EMPTY_TRASH = Object.freeze({ version: 1, entries: Object.freeze([]) });
function errorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function failCorrupt(message, id) {
    throw new TrashError('TRASH_CORRUPT', message, id === undefined ? {} : { id });
}
/** 读取根内文本（ENOENT 返回 null；叶子或父目录符号链接越出真实根时拒绝）。 */
async function readRootText(root, relative) {
    let realRoot;
    try {
        realRoot = await realpath(root);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return null;
        throw error;
    }
    let candidate;
    try {
        candidate = await resolveWithinRealRoot(root, relative);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return null;
        throw error;
    }
    let real;
    try {
        real = await realpath(candidate);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return null;
        throw error;
    }
    if (!isWithin(realRoot, real) || real === realRoot)
        throw new RangeError('路径越出记忆根目录');
    return readFile(real, 'utf8');
}
/** 严格校验一条回收项（字段、INDEX/正文格式、id 一致性）。 */
function validateEntry(value, position) {
    const at = `回收站第 ${position + 1} 条`;
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        failCorrupt(`${at}不是对象`);
    const record = value;
    if (typeof record.id !== 'string' || record.id === '')
        failCorrupt(`${at}缺少 id`);
    const id = record.id;
    try {
        validatePathSegment(id);
    }
    catch {
        failCorrupt(`${at} id 非法`, id);
    }
    if (typeof record.reason !== 'string' || !TRASH_REASONS.includes(record.reason))
        failCorrupt(`${at}原因无效`, id);
    if (record.fromZone !== 'hot' && record.fromZone !== 'faded')
        failCorrupt(`${at}来源区无效`, id);
    if (typeof record.trashedAt !== 'string')
        failCorrupt(`${at}移入时间无效`, id);
    try {
        epochMillis(record.trashedAt);
    }
    catch {
        failCorrupt(`${at}移入时间无效`, id);
    }
    const strength = record.strength;
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 1)
        failCorrupt(`${at}原强度无效`, id);
    if (record.detail !== undefined && typeof record.detail !== 'string')
        failCorrupt(`${at}细分原因无效`, id);
    if (typeof record.index !== 'object' || record.index === null || Array.isArray(record.index))
        failCorrupt(`${at}缺少 INDEX 元数据`, id);
    let index;
    try {
        const parsed = parseIndexTable(serializeIndexTable([record.index]));
        index = parsed[0];
    }
    catch (error) {
        failCorrupt(`${at} INDEX 元数据损坏：${errorMessage(error)}`, id);
    }
    if (index.id !== id)
        failCorrupt(`${at} id 与 INDEX 元数据不一致`, id);
    if (record.topic !== index.topic)
        failCorrupt(`${at}主题与 INDEX 元数据不一致`, id);
    let body = null;
    if (record.body !== null && record.body !== undefined) {
        if (typeof record.body !== 'object' || Array.isArray(record.body))
            failCorrupt(`${at}正文损坏`, id);
        try {
            body = parseBodyDocument(`${serializeBodyLine(record.body)}\n`)[0];
        }
        catch (error) {
            failCorrupt(`${at}正文损坏：${errorMessage(error)}`, id);
        }
        if (body.id !== id)
            failCorrupt(`${at}正文 id 与条目不一致`, id);
    }
    return {
        id,
        topic: index.topic,
        index,
        body,
        fromZone: record.fromZone,
        trashedAt: record.trashedAt,
        reason: record.reason,
        ...(typeof record.detail === 'string' ? { detail: record.detail } : {}),
        strength,
    };
}
/** 严格解析回收站存储；任何损坏都抛 TRASH_CORRUPT，绝不把损坏数据当成空回收站覆盖。 */
export function parseTrashStore(text) {
    let data;
    try {
        data = JSON.parse(text);
    }
    catch {
        throw new TrashError('TRASH_CORRUPT', '回收站数据不是合法 JSON');
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data))
        throw new TrashError('TRASH_CORRUPT', '回收站数据根节点不是对象');
    const record = data;
    if (record.version !== 1)
        throw new TrashError('TRASH_CORRUPT', '回收站数据版本不受支持');
    if (!Array.isArray(record.entries))
        throw new TrashError('TRASH_CORRUPT', '回收站条目列表损坏');
    const entries = record.entries.map((item, position) => validateEntry(item, position));
    const seen = new Set();
    for (const entry of entries) {
        if (seen.has(entry.id))
            throw new TrashError('TRASH_CORRUPT', `回收站存在重复 id：${entry.id}`, { id: entry.id });
        seen.add(entry.id);
    }
    return { version: 1, entries };
}
export function serializeTrashStore(store) {
    return `${JSON.stringify({ version: 1, entries: store.entries })}\n`;
}
export function emptyTrashStore() {
    return EMPTY_TRASH;
}
/**
 * 读取回收站存储（严格）。缺失返回空回收站与 raw=null；损坏抛 TRASH_CORRUPT；
 * `trash/` 或存储文件被换成指向根外的链接时抛 RangeError。
 */
export async function readTrashStore(root) {
    const raw = await readRootText(root, TRASH_STORE);
    if (raw === null)
        return { raw: null, store: EMPTY_TRASH };
    return { raw, store: parseTrashStore(raw) };
}
/** 在应用带回收站写入的事务前，确保受管的 `trash/` 目录已在根内真实创建。 */
export async function ensureTrashDir(root) {
    await mkdirWithinRealRoot(root, TRASH_DIR);
}
/** 构造并即时校验一条回收项；坏记录绝不进入回收站。 */
export function makeTrashEntry(input) {
    let index;
    try {
        index = parseIndexTable(serializeIndexTable([input.index]))[0];
    }
    catch (error) {
        throw new TypeError(`回收站条目 INDEX 元数据无效：${errorMessage(error)}`);
    }
    let body = null;
    if (input.body !== null) {
        try {
            body = parseBodyDocument(`${serializeBodyLine(input.body)}\n`)[0];
        }
        catch (error) {
            throw new TypeError(`回收站条目正文无效：${errorMessage(error)}`);
        }
        if (body.id !== input.index.id)
            throw new TypeError('回收站条目正文 id 与 INDEX 不一致');
    }
    if (!Number.isFinite(input.strength) || input.strength < 0 || input.strength > 1)
        throw new RangeError('回收站条目原强度必须为 [0, 1] 范围内的有限数');
    epochMillis(input.trashedAt);
    return {
        id: index.id,
        topic: index.topic,
        index,
        body,
        fromZone: index.zone,
        trashedAt: input.trashedAt,
        reason: input.reason,
        ...(input.detail === undefined ? {} : { detail: input.detail }),
        strength: input.strength,
    };
}
/** 追加回收项（同 id 以最新一次移入为准，先移除旧记录再追加，保证回收站 id 唯一）。 */
export function appendTrashEntries(store, additions) {
    if (additions.length === 0)
        return store;
    const addedIds = new Set(additions.map(entry => entry.id));
    const kept = store.entries.filter(entry => !addedIds.has(entry.id));
    return { version: 1, entries: [...kept, ...additions] };
}
/** 从回收站存储里移除指定 id 并返回新存储（不改原对象）。 */
export function withoutTrashEntry(store, id) {
    return { version: 1, entries: store.entries.filter(entry => entry.id !== id) };
}
// ---------------------------------------------------------------- 审计行（无正文）
export function trashInAuditLine(entry) {
    const detail = entry.detail === undefined ? '' : ` detail=${entry.detail}`;
    return `${entry.trashedAt} trash-in id=${entry.id} topic=${entry.topic} reason=${entry.reason}${detail}`
        + ` from=${entry.fromZone} strength=${entry.strength.toFixed(3)}\n`;
}
export function trashRestoredAuditLine(entry, at) {
    return `${at} trash-restored id=${entry.id} topic=${entry.topic} from=trash to=hot\n`;
}
export function trashPurgedAuditLine(entry, at, cause) {
    return `${at} trash-purged id=${entry.id} topic=${entry.topic} cause=${cause} reason=${entry.reason} from=trash\n`;
}
/**
 * 永久清除已满 `trash_days` 的回收条目（逐条写 `trash-purged cause=expired` 审计）。
 *
 * 由 `pruneRetention` 在归档锁内调用（回收站存储更新与审计追加在同一事务里提交，
 * 失败回滚或崩溃重放，不会出现“条目已删但无审计”）。存储损坏时抛 TRASH_CORRUPT，
 * 原数据保持不变。
 */
export async function purgeExpiredTrash(root, config, now) {
    const nowMs = epochMillis(now);
    const retentionMs = config.trash_days * DAY_MS;
    const { raw, store } = await readTrashStore(root);
    if (raw === null || store.entries.length === 0)
        return { purged: 0, remaining: store.entries.length };
    const keep = [];
    const expired = [];
    for (const entry of store.entries) {
        // 满/超过 trash_days 天才到期（沿用旧保留期口径：恰好等于期限的那个瞬间仍保留）；
        // trashedAt 在 now 之后（时钟回拨）一律保留。
        if (nowMs - epochMillis(entry.trashedAt) > retentionMs)
            expired.push(entry);
        else
            keep.push(entry);
    }
    if (expired.length === 0)
        return { purged: 0, remaining: store.entries.length };
    const reconcileOld = await readRootText(root, 'reconcile.log');
    const audit = expired.map(entry => trashPurgedAuditLine(entry, now, 'expired')).join('');
    const reconcileAfter = `${reconcileOld ?? ''}${audit}`;
    const trashAfter = serializeTrashStore({ version: 1, entries: keep });
    const operations = [];
    const add = (phase, target, before, after) => {
        if (after === null || after === before)
            return;
        operations.push({
            sequence: operations.length + 1, phase, target,
            beforeHash: hashContent(before), afterHash: hashContent(after), payload: after,
        });
    };
    add('report', TRASH_STORE, raw, trashAfter);
    add('report', 'reconcile.log', reconcileOld, reconcileAfter);
    if (operations.length === 0)
        return { purged: 0, remaining: store.entries.length };
    const hour = archiveHour(now);
    const transaction = { runId: `trash-expire-${hour}`, hour, archiveVersion: '1', operations };
    await prepareTransaction(root, transaction, { advanceCursor: false });
    const outcome = await applyTransaction(root, transaction);
    if (outcome.status === 'reconcile')
        throw new TrashError('TRASH_CONFLICT', `回收站到期清理转人工：${outcome.reconciled ?? '未知目标'} 已被其他进程修改`);
    await commitTransaction(root, transaction, now, { advanceCursor: false });
    return { purged: expired.length, remaining: keep.length };
}
/**
 * 只读诊断列表（不持锁，基于原子落盘的存储快照）。最新移入在前。
 * 条目摘要不含正文；`trash/` 被换成越界链接时抛 RangeError；整文件损坏抛 TRASH_CORRUPT。
 */
export async function listTrash(root, options = {}) {
    const config = resolveConfig(options.config ?? {});
    const generatedAt = options.now ?? new Date().toISOString();
    epochMillis(generatedAt);
    const requestedLimit = options.limit;
    const limit = typeof requestedLimit === 'number' && Number.isSafeInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 500)
        : 50;
    const requestedOffset = options.offset;
    const offset = typeof requestedOffset === 'number' && Number.isSafeInteger(requestedOffset) && requestedOffset > 0
        ? requestedOffset
        : 0;
    const retentionMs = config.trash_days * DAY_MS;
    const corrupt = [];
    const valid = [];
    const raw = await readRootText(root, TRASH_STORE);
    if (raw !== null && raw.trim() !== '') {
        let data;
        try {
            data = JSON.parse(raw);
        }
        catch {
            throw new TrashError('TRASH_CORRUPT', '回收站数据不是合法 JSON');
        }
        if (typeof data !== 'object' || data === null || Array.isArray(data))
            throw new TrashError('TRASH_CORRUPT', '回收站数据根节点不是对象');
        const record = data;
        if (record.version !== 1)
            throw new TrashError('TRASH_CORRUPT', '回收站数据版本不受支持');
        if (!Array.isArray(record.entries))
            throw new TrashError('TRASH_CORRUPT', '回收站条目列表损坏');
        record.entries.forEach((item, position) => {
            try {
                valid.push(validateEntry(item, position));
            }
            catch (error) {
                const maybeId = typeof item === 'object' && item !== null
                    && typeof item.id === 'string'
                    ? item.id
                    : null;
                corrupt.push({ position, id: maybeId, problem: errorMessage(error) });
            }
        });
    }
    const sorted = [...valid].sort((a, b) => epochMillis(b.trashedAt) - epochMillis(a.trashedAt)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const entries = sorted.slice(offset, offset + limit).map(entry => ({
        id: entry.id,
        topic: entry.topic,
        trashedAt: entry.trashedAt,
        reason: entry.reason,
        ...(entry.detail === undefined ? {} : { detail: entry.detail }),
        fromZone: entry.fromZone,
        purgeAfter: new Date(epochMillis(entry.trashedAt) + retentionMs).toISOString(),
        strength: entry.strength,
        pin: entry.index.pin,
        rep: entry.index.rep,
        summary: entry.index.summary,
        tags: [...entry.index.tags],
    }));
    return {
        total: sorted.length, limit, offset, entries, corrupt,
        trashDays: config.trash_days, generatedAt,
    };
}
function assertValidId(id) {
    if (typeof id !== 'string' || id.trim() === '')
        throw new TrashError('TRASH_INVALID_ID', '回收站条目 id 必须是非空字符串');
    try {
        validatePathSegment(id);
    }
    catch {
        throw new TrashError('TRASH_INVALID_ID', '回收站条目 id 含非法字符', { id });
    }
    return id;
}
function assertValidNow(nowInput) {
    const now = nowInput ?? new Date().toISOString();
    try {
        epochMillis(now);
    }
    catch {
        throw new TrashError('TRASH_INVALID_NOW', `回收站操作时间无效：${String(nowInput)}`);
    }
    return now;
}
/**
 * 按精确 id 把回收项恢复到热区（`facts.md`）。
 *
 * 语义：
 * - 写回 INDEX 与 `facts.md`、`lastReinforcedAt = now`、清 `fadeCandidateAt` / `fadedAt`，
 *   保留原 topic / 摘要 / 标签 / 正文 / pin / rep / createdAt / confidence；
 * - 活跃库已有同 id（INDEX 或正文孤儿行）→ `TRASH_ACTIVE_ID_CONFLICT`；
 * - 活跃库已满（`entries.length >= memory_max_entries`）→ `TRASH_FULL`，不挤掉其他记忆；
 * - 回收项不存在 → `TRASH_NOT_FOUND`；回收项损坏/缺正文 → `TRASH_CORRUPT`；
 * - 锁忙 → `TRASH_BUSY`；
 * - 写入走同一事务（INDEX + facts.md + 回收站存储 + reconcile 审计），失败自动回滚，
 *   崩溃由下一次 `recoverBeforeWrite` 重放完成；
 * - 审计逐条写 `trash-restored id=… topic=… from=trash to=hot`。
 */
export async function restoreTrashEntry(root, idInput, nowInput, options = {}) {
    const config = resolveConfig(options.config ?? {});
    assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
    const id = assertValidId(idInput);
    const now = assertValidNow(nowInput);
    const runId = options.runId ?? `trash-restore-${archiveHour(now)}`;
    const lockDir = join(root, '.lock');
    try {
        return await withArchiveLock(lockDir, {
            runId, pid: process.pid, acquiredAt: now, heartbeatAt: now,
        }, {
            now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
            waitMs: options.lockWaitMs ?? 5_000, retryMs: 25,
        }, async (assertHeld) => {
            await recoverBeforeWrite(root);
            const indexOld = await readRootText(root, 'INDEX.md');
            const entries = indexOld === null ? [] : parseIndexTable(indexOld);
            if (entries.some(entry => entry.id === id))
                throw new TrashError('TRASH_ACTIVE_ID_CONFLICT', `活跃库已存在同 id 记忆，拒绝从回收站恢复：${id}`, { id, detail: { activeRows: entries.length } });
            if (entries.length >= config.memory_max_entries)
                throw new TrashError('TRASH_FULL', `活跃库已满（${entries.length}/${config.memory_max_entries}），拒绝恢复 ${id}；请先释放空间`, { id, detail: { rows: entries.length, capacity: config.memory_max_entries } });
            const { raw, store } = await readTrashStore(root);
            const position = store.entries.findIndex(entry => entry.id === id);
            if (position < 0)
                throw new TrashError('TRASH_NOT_FOUND', `回收站中没有条目：${id}`, { id });
            const item = store.entries[position];
            if (item.body === null)
                throw new TrashError('TRASH_CORRUPT', `回收站条目缺少正文，无法恢复：${id}`, { id });
            const { bodyTexts, fileOf } = await readBodyState(root);
            if (fileOf.has(id))
                throw new TrashError('TRASH_ACTIVE_ID_CONFLICT', `活跃正文中已存在同 id 的孤儿行，拒绝恢复以免重复：${id}`, { id, detail: { where: 'body' } });
            const restored = {
                ...item.index,
                zone: 'hot',
                file: 'facts.md',
                lastReinforcedAt: now,
                fadeCandidateAt: null,
                fadedAt: null,
            };
            const nextEntries = [...entries, restored];
            const indexAfter = serializeIndexTable(nextEntries);
            const factsBefore = bodyTexts['facts.md'] ?? null;
            const line = serializeBodyLine(item.body);
            const factsAfter = factsBefore === null || factsBefore === ''
                ? `${line}\n`
                : `${factsBefore.endsWith('\n') ? factsBefore : `${factsBefore}\n`}${line}\n`;
            const remaining = store.entries.filter((_, index) => index !== position);
            const trashAfter = serializeTrashStore({ version: 1, entries: remaining });
            const reconcileOld = await readRootText(root, 'reconcile.log');
            const reconcileAfter = `${reconcileOld ?? ''}${trashRestoredAuditLine(item, now)}`;
            const operations = [];
            const add = (phase, target, before, after) => {
                if (after === null || after === before)
                    return;
                operations.push({
                    sequence: operations.length + 1, phase, target,
                    beforeHash: hashContent(before), afterHash: hashContent(after), payload: after,
                });
            };
            add('index', 'INDEX.md', indexOld, indexAfter);
            add('body', 'facts.md', factsBefore, factsAfter);
            add('report', TRASH_STORE, raw, trashAfter);
            add('report', 'reconcile.log', reconcileOld, reconcileAfter);
            if (operations.length === 0)
                throw new TrashError('TRASH_WRITE_FAILED', `恢复没有可提交的内容：${id}`, { id });
            const transaction = {
                runId, hour: archiveHour(now), archiveVersion: '1', operations,
            };
            await assertHeld();
            await prepareTransaction(root, transaction, { advanceCursor: false });
            const outcome = await applyTransaction(root, transaction, { assertHeld });
            if (outcome.status === 'reconcile')
                throw new TrashError('TRASH_CONFLICT', `恢复转人工：${outcome.reconciled ?? '未知目标'} 已被其他进程修改`, { id });
            await commitTransaction(root, transaction, now, { advanceCursor: false, assertHeld });
            return {
                ok: true, id, topic: item.topic, restoredAt: now,
                zone: 'hot', file: 'facts.md', rep: restored.rep,
                rows: nextEntries.length, capacity: config.memory_max_entries, remainingTrash: remaining.length,
            };
        });
    }
    catch (error) {
        if (isLockBusyError(error))
            throw new TrashError('TRASH_BUSY', '归档锁暂被占用，回收站恢复未执行，请稍后重试', { id, detail: { retryable: true } });
        throw error;
    }
}
/**
 * 按精确 id 立即永久清除一条回收项（手动操作，不要求满 trash_days，不隐式批量）。
 *
 * 只改回收站存储与 reconcile 审计（同一事务，advanceCursor:false），不碰活跃 INDEX / 正文。
 * 审计逐条写 `trash-purged … cause=manual`。条目不存在 → `TRASH_NOT_FOUND`。
 */
export async function purgeTrashEntry(root, idInput, nowInput, options = {}) {
    const config = resolveConfig(options.config ?? {});
    assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
    const id = assertValidId(idInput);
    const now = assertValidNow(nowInput);
    const runId = options.runId ?? `trash-purge-${archiveHour(now)}`;
    const lockDir = join(root, '.lock');
    try {
        return await withArchiveLock(lockDir, {
            runId, pid: process.pid, acquiredAt: now, heartbeatAt: now,
        }, {
            now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
            waitMs: options.lockWaitMs ?? 5_000, retryMs: 25,
        }, async (assertHeld) => {
            await recoverBeforeWrite(root);
            const { raw, store } = await readTrashStore(root);
            const position = store.entries.findIndex(entry => entry.id === id);
            if (position < 0)
                throw new TrashError('TRASH_NOT_FOUND', `回收站中没有条目：${id}`, { id });
            const item = store.entries[position];
            const remaining = store.entries.filter((_, index) => index !== position);
            const trashAfter = serializeTrashStore({ version: 1, entries: remaining });
            const reconcileOld = await readRootText(root, 'reconcile.log');
            const reconcileAfter = `${reconcileOld ?? ''}${trashPurgedAuditLine(item, now, 'manual')}`;
            const operations = [];
            const add = (phase, target, before, after) => {
                if (after === null || after === before)
                    return;
                operations.push({
                    sequence: operations.length + 1, phase, target,
                    beforeHash: hashContent(before), afterHash: hashContent(after), payload: after,
                });
            };
            add('report', TRASH_STORE, raw, trashAfter);
            add('report', 'reconcile.log', reconcileOld, reconcileAfter);
            if (operations.length === 0)
                throw new TrashError('TRASH_WRITE_FAILED', `清除没有可提交的内容：${id}`, { id });
            const transaction = {
                runId, hour: archiveHour(now), archiveVersion: '1', operations,
            };
            await assertHeld();
            await prepareTransaction(root, transaction, { advanceCursor: false });
            const outcome = await applyTransaction(root, transaction, { assertHeld });
            if (outcome.status === 'reconcile')
                throw new TrashError('TRASH_CONFLICT', `彻底清除转人工：${outcome.reconciled ?? '未知目标'} 已被其他进程修改`, { id });
            await commitTransaction(root, transaction, now, { advanceCursor: false, assertHeld });
            return {
                ok: true, id, topic: item.topic, purgedAt: now, reason: item.reason, remaining: remaining.length,
            };
        });
    }
    catch (error) {
        if (isLockBusyError(error))
            throw new TrashError('TRASH_BUSY', '归档锁暂被占用，回收站彻底清除未执行，请稍后重试', { id, detail: { retryable: true } });
        throw error;
    }
}
