/**
 * 手工「整合并清理」：用户主动点的一次性修复动作。
 *
 * 语义（2.6.0 明确并统一在同一持锁流程里）：
 *   1. **先强制整合**：即使库还很空也会做一次相似记忆整合（`merged` 可能 >0）；
 *      被合并的条目进入回收站（`trash/trash.json`）并逐条写 `trash-in` 审计。
 *   2. **再按空间回收**：把 INDEX 压到 `capacity × (1 - targetFreeRatio)` 行以下；
 *      单次最多 `ceil(capacity × 5%)` 条（至少 1 条；显式 `maxRemovals` 可覆盖）。
 *      腾空目标（默认 10%）需要多次操作分批逼近，不再暗示一次到 10%。
 *   3. 被腾空的条目**同样先移入回收站**，不再永久硬删；可在回收站恢复或手动彻底清除。
 *
 * 与小时归档的容量回收（core/capacity.js）不是同一件事：
 * - 归档容量回收由「超上限/满库」触发，删除量受共享单轮预算约束；
 * - 这里由目标空位推算，候选排序与过滤口径保持一致（先冷区、同区强度升序、
 *   最久未强化兜底，置顶与保护期内一律不动）。
 * - 归档每小时跑一次、有 cursor 与配额；这里是一次性的，不推进 cursor。
 *
 * 并发与一致性：
 * - 整合与腾空在**同一把归档锁**内顺序执行；拿不到锁时不开始任何动作，抛出
 *   `ReclaimConflictError(code='reclaim-busy', progress={merged:0,removed:0,committed:false})`。
 * - 回收事务（INDEX + 双正文 + 回收站 + reconcile 审计）要么全部提交，要么回滚；
 *   若整合已提交而腾空冲突/失败，错误对象带 `progress`（`merged` 等已提交进度）。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from "../config.js";
import { createDecayPolicy } from "../core/decay.js";
import { hashContent } from "../core/journal.js";
import { archiveHour, elapsedHours, epochMillis } from "../core/time.js";
import { readBodyState } from "./bodies.js";
import { consolidateOnceLocked } from "./consolidate-run.js";
import { parseIndexTable, serializeIndexTable } from "./format.js";
import { isLockBusyError, withArchiveLock } from "./lock.js";
import { assertRootWritable } from "./paths.js";
import { applyTransaction, commitTransaction, prepareTransaction, recoverBeforeWrite } from "./transaction.js";
import { TRASH_STORE, appendTrashEntries, ensureTrashDir, makeTrashEntry, readTrashStore, serializeTrashStore, trashInAuditLine, } from "./trash.js";
/** 默认希望回收后留出的空位比例。 */
const DEFAULT_TARGET_FREE_RATIO = 0.1;
/**
 * 手工回收的结构化忙/冲突错误（不再裸 500）。
 * 调用方（host / 面板）可据此返回 409 并带上 `progress` 已提交进度。
 */
export class ReclaimConflictError extends Error {
    code;
    busy;
    progress;
    constructor(code, message, progress) {
        super(message);
        this.name = 'ReclaimConflictError';
        this.code = code;
        this.busy = code === 'reclaim-busy';
        this.progress = Object.freeze({ ...progress });
    }
}
export function isReclaimConflictError(error) {
    return error instanceof ReclaimConflictError;
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
async function readText(root, relative) {
    try {
        return await readFile(join(root, relative), 'utf8');
    }
    catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
            return null;
        throw error;
    }
}
/**
 * 单次腾空上限：`max(1, ceil(capacity × 5%))`，显式 maxRemovals 可覆盖（0 表示不腾空）。
 * 满库点一次最多腾出约 5% 空位，要到默认 10% 目标需要分批多次操作。
 */
function maxRemovalsPerRun(capacity, options) {
    if (Number.isSafeInteger(options.maxRemovals) && options.maxRemovals >= 0)
        return options.maxRemovals;
    return Math.max(1, Math.ceil(capacity * 0.05));
}
/**
 * 按正文行去掉指定 id 的条目：只删 `- [<id>] …` 行，其余行原样（含空行以外的字节）保留。
 * 空文件写成空字符串；非空末尾保持一个 `\n`。
 */
function stripBodyLines(text, removedIds) {
    if (text === null)
        return null;
    const out = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line.startsWith('- [')) {
            const close = line.indexOf(']', 3);
            const id = close < 0 ? null : line.slice(3, close);
            if (id !== null && removedIds.has(id))
                continue;
            out.push(raw);
            continue;
        }
        // 空行（含文件末尾那个）不进结果，避免留下连续空行。
        if (line !== '')
            out.push(raw);
    }
    return out.length === 0 ? '' : `${out.join('\n')}\n`;
}
/**
 * 回收空间。
 *
 * @param root 记忆库目录。
 * @param options 配置 / now / targetFreeRatio / maxRemovals。
 * @returns `merged`（强制整合）、`removed`（为腾空移出活跃库）、`trashed`（移入回收站总数）、
 *          `rows`、`capacity`，以及可选的 `skipped`。
 * @throws ReclaimConflictError 锁忙（code='reclaim-busy'）或整合后腾空冲突/失败（code='reclaim-conflict'），
 *         均带 `progress` 已提交进度。
 */
export async function reclaimSpace(root, options = {}) {
    const config = resolveConfig(options.config ?? {});
    assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
    const nowIso = options.now ?? new Date().toISOString();
    // 先校验时间：非法 now 必须在动任何文件之前失败。
    epochMillis(nowIso);
    const capacity = config.memory_max_entries;
    const rawRatio = Number.isFinite(options.targetFreeRatio)
        ? options.targetFreeRatio
        : DEFAULT_TARGET_FREE_RATIO;
    const targetFreeRatio = Math.min(1, Math.max(0, rawRatio));
    const maxRemovals = maxRemovalsPerRun(capacity, options);
    /** 腾空到这个行数即达标（capacity * (1 - ratio) 的整数下界）。 */
    const targetRows = Math.max(0, Math.floor(capacity * (1 - targetFreeRatio)));
    // 空库 / 坏 INDEX 在取锁前就返回，不创建任何文件（沿用旧行为）。
    const peekText = await readText(root, 'INDEX.md');
    if (peekText === null)
        return { merged: 0, removed: 0, trashed: 0, rows: 0, capacity };
    let peekEntries;
    try {
        peekEntries = parseIndexTable(peekText);
    }
    catch {
        return { merged: 0, removed: 0, trashed: 0, rows: 0, capacity, skipped: 'bad-index' };
    }
    const hour = archiveHour(nowIso);
    const runId = `reclaim-${hour}`;
    const lockDir = join(root, '.lock');
    const busyProgress = {
        merged: 0, removed: 0, trashed: 0, rows: peekEntries.length, capacity, committed: false,
    };
    try {
        return await withArchiveLock(lockDir, {
            runId, pid: process.pid, acquiredAt: nowIso, heartbeatAt: nowIso,
        }, {
            now: nowIso, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
        }, async (assertHeld) => {
            await recoverBeforeWrite(root);
            // 1. 先强制整合（同一把锁内，不再嵌套取锁）。整合失败不让整件事失败：
            //    用户要的是「腾出空间」，同类合并只是顺手做的；但已提交的合并会体现在返回值/错误里。
            let merged = 0;
            try {
                const consolidated = await consolidateOnceLocked(root, {
                    config, now: new Date(nowIso), force: true, assertHeld,
                });
                merged = typeof consolidated.merged === 'number' ? consolidated.merged : 0;
            }
            catch (error) {
                console.warn('[dsh-memory][reclaim] 整合失败：', errorMessage(error));
            }
            const afterMergeProgress = (removed, rows, committed) => ({
                merged, removed, trashed: merged + removed, rows, capacity, committed: committed || merged > 0,
            });
            await recoverBeforeWrite(root);
            // 2. 锁内重读：整合刚改过 INDEX，以最新内容为准。
            const indexOld = await readText(root, 'INDEX.md');
            if (indexOld === null) {
                return { merged, removed: 0, trashed: merged, rows: 0, capacity };
            }
            let entries;
            try {
                entries = parseIndexTable(indexOld);
            }
            catch {
                return { merged, removed: 0, trashed: merged, rows: 0, capacity, skipped: 'bad-index' };
            }
            const need = entries.length - targetRows;
            if (need <= 0) {
                return { merged, removed: 0, trashed: merged, rows: entries.length, capacity, skipped: 'enough-space' };
            }
            if (maxRemovals <= 0) {
                return { merged, removed: 0, trashed: merged, rows: entries.length, capacity };
            }
            const decay = createDecayPolicy(config);
            // 候选：先冷区后热区，同区按衰减强度升序（最弱先走），再按最后强化时间与 id 兜底，
            // 与 core/capacity.js 的 proposeCapacityTrash 同序。置顶与保护期内的直接排除。
            const eligible = [];
            for (const entry of entries) {
                if (entry.pin === true)
                    continue;
                if (elapsedHours(nowIso, entry.createdAt) < config.protect_hours)
                    continue;
                const { strength } = decay.evaluate(entry, nowIso);
                if (!Number.isFinite(strength) || strength < 0 || strength > 1) {
                    throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
                }
                eligible.push({ entry, strength, zoneRank: entry.zone === 'faded' ? 0 : 1 });
            }
            eligible.sort((a, b) => a.zoneRank - b.zoneRank
                || a.strength - b.strength
                || epochMillis(a.entry.lastReinforcedAt) - epochMillis(b.entry.lastReinforcedAt)
                || (a.entry.id < b.entry.id ? -1 : a.entry.id > b.entry.id ? 1 : 0));
            // 腾空到目标为止，且单次不超过上限；候选不够就停在候选用完（不重试、不扩到置顶）。
            const picks = eligible.slice(0, Math.min(need, maxRemovals));
            if (picks.length === 0) {
                return { merged, removed: 0, trashed: merged, rows: entries.length, capacity };
            }
            const removedIds = new Set(picks.map(pick => pick.entry.id));
            const { bodyTexts, bodies } = await readBodyState(root);
            const bodyById = new Map(bodies.map(body => [body.id, body]));
            const bodyAfter = {};
            for (const file of ['facts.md', 'faded.md']) {
                bodyAfter[file] = stripBodyLines(bodyTexts[file] ?? null, removedIds);
            }
            const nextEntries = entries.filter(entry => !removedIds.has(entry.id));
            // 清空时写「只剩表头」的表而不是空字符串：空文件 parseIndexTable 会判 bad-index，
            // 那会让下一次回收直接罢工（consolidate 写空串的历史包袱不跟它学）。
            const indexAfter = serializeIndexTable(nextEntries);
            // 被腾空的条目先移入回收站（完整 INDEX 元数据 + 正文 + 原强度 + 原因/来源）。
            const trashEntries = picks.map(({ entry, strength }) => makeTrashEntry({
                index: entry,
                body: bodyById.get(entry.id) ?? null,
                trashedAt: nowIso,
                reason: 'reclaim',
                strength,
            }));
            const trashBefore = await readTrashStore(root);
            const trashAfter = serializeTrashStore(appendTrashEntries(trashBefore.store, trashEntries));
            await ensureTrashDir(root);
            const reconcileOld = await readText(root, 'reconcile.log');
            const reconcileAfter = `${reconcileOld ?? ''}${trashEntries.map(trashInAuditLine).join('')}`;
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
            for (const file of ['facts.md', 'faded.md']) {
                add('body', file, bodyTexts[file] ?? null, bodyAfter[file] ?? null);
            }
            add('report', TRASH_STORE, trashBefore.raw, trashAfter);
            add('report', 'reconcile.log', reconcileOld, reconcileAfter);
            if (operations.length === 0) {
                return { merged, removed: 0, trashed: merged, rows: entries.length, capacity };
            }
            const transaction = { runId, hour, archiveVersion: '1', operations };
            // 3. 提交前复核仍持锁：被抢占就中止，绝不和别的进程双写。
            try {
                await assertHeld();
                await prepareTransaction(root, transaction, { advanceCursor: false });
                const outcome = await applyTransaction(root, transaction, { assertHeld });
                if (outcome.status === 'reconcile') {
                    throw new ReclaimConflictError('reclaim-conflict', `回收转人工：${outcome.reconciled ?? '未知目标'} 已被其他进程修改；本次腾空未提交`, afterMergeProgress(0, entries.length, false));
                }
                // 回收不是归档：不得推进 cursor。
                await commitTransaction(root, transaction, nowIso, { advanceCursor: false, assertHeld });
            }
            catch (error) {
                if (error instanceof ReclaimConflictError)
                    throw error;
                // 事务写入失败已由 applyTransaction 回滚本次腾空；锁丢失/其它错误保留原始原因，
                // 但带上已提交进度（强制整合可能已落盘）。
                throw new ReclaimConflictError('reclaim-conflict', `腾空事务未完成（本次腾空已回滚）：${errorMessage(error)}`, afterMergeProgress(0, entries.length, false));
            }
            return { merged, removed: picks.length, trashed: merged + picks.length, rows: nextEntries.length, capacity };
        });
    }
    catch (error) {
        if (error instanceof ReclaimConflictError)
            throw error;
        if (isLockBusyError(error)) {
            throw new ReclaimConflictError('reclaim-busy', '另一个回收或归档正在进行，本次回收未开始（未提交任何变更）；请稍后重试', busyProgress);
        }
        throw error;
    }
}
