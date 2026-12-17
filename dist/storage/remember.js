/**
 * 单条候选的即时写入（`memory_remember` 工具的数据面）。
 *
 * 复用归档的准入逻辑：分类、配额、正文与 INDEX 写入、旧值留痕、超配额回写 pending，
 * 全部在归档锁内、同一个事务里完成。持锁期间按 lock_heartbeat_s 续期。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from "../config.js";
import { archiveHour } from "../core/time.js";
import { assertCandidateWritable, validatePathSegment } from "../core/validation.js";
import { planAdmit } from "./admit.js";
import { assertRootWritable } from "./paths.js";
import { readBodyState } from "./bodies.js";
import { parseIndexTable } from "./format.js";
import { withArchiveLock } from "./lock.js";
import { readPending } from "./pending-store.js";
import { readQuotaUsage, recordQuotaCreated } from "./quota.js";
import { applyTransaction, commitTransaction, prepareTransaction, recoverBeforeWrite } from "./transaction.js";
function errorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
}
async function readText(root, relative) {
    try {
        return await readFile(join(root, relative), 'utf8');
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return null;
        throw error;
    }
}
export async function rememberCandidate(root, candidate, options) {
    // storage 层不信任调用方：候选必须先证明能落盘，否则坏行会进 pending 并卡死归档。
    assertCandidateWritable(candidate);
    const config = resolveConfig(options.config ?? {});
    assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
    const hour = archiveHour(options.now);
    const runId = options.runId;
    const lockDir = join(root, '.lock');
    return withArchiveLock(lockDir, {
        runId, pid: process.pid, acquiredAt: options.now, heartbeatAt: options.now,
    }, {
        now: options.now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
        // 短写遇到归档/其他写入持锁时有界等待，不再立刻把工具调用报成失败。
        waitMs: 5_000, retryMs: 25,
    }, async (assertHeld) => {
        // 写前先恢复本根任何未决事务，绝不在半应用状态上继续叠加新写入。
        await recoverBeforeWrite(root);
        const indexOld = await readText(root, 'INDEX.md');
        const entries = indexOld === null ? [] : parseIndexTable(indexOld);
        const { bodyTexts, bodies, fileOf } = await readBodyState(root);
        const pendingText = await readText(root, 'pending.md');
        const pending = await readPending(root);
        const reconcileText = await readText(root, 'reconcile.log');
        const usage = await readQuotaUsage(root, options.now);
        const plan = planAdmit({
            entries, indexText: indexOld, bodies, bodyTexts, fileOf,
            pending, pendingText, reconcileText,
        }, {
            hour,
            now: options.now,
            runId,
            candidates: [candidate],
            usage,
            ...(options.session === undefined ? {} : { session: validatePathSegment(options.session) }),
            config,
        });
        if (plan.transaction.operations.length === 0) {
            return plan.rejectedPending.length > 0
                ? { kind: 'rejected', id: null, reason: 'pending_full' }
                : { kind: plan.deferred.length > 0 ? 'deferred' : 'duplicate', id: null };
        }
        await assertHeld();
        await prepareTransaction(root, plan.transaction);
        const applied = await applyTransaction(root, plan.transaction, { assertHeld });
        if (applied.status === 'reconcile') {
            throw new Error(`写入转人工：${applied.reconciled ?? '未知目标'} 已被其他进程修改`);
        }
        // 单条写入不是归档：不得推进 cursor，否则会跳过那一小时的归档。
        await commitTransaction(root, plan.transaction, options.now, { advanceCursor: false, assertHeld });
        await assertHeld();
        await recordQuotaCreated(root, plan.counts.created, options.now);
        if (plan.counts.created > 0)
            return { kind: 'created', id: plan.createdIds[0] ?? null };
        if (plan.counts.updated > 0)
            return { kind: 'updated', id: plan.updatedIds[0] ?? null };
        if (plan.rejectedPending.length > 0)
            return { kind: 'rejected', id: null, reason: 'pending_full' };
        if (plan.deferred.length > 0)
            return { kind: 'deferred', id: null };
        return { kind: 'duplicate', id: null };
    });
}
