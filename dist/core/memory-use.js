/**
 * 「实际使用」回执（2.6.0）。
 *
 * `memory_use` 只记录模型确认实际采纳/引用了哪些记忆 id：
 *   - 落一条脱敏使用回执到 `.runtime/used-YYYY-MM-DD.jsonl`（评测/审计用，不含正文）；
 *   - 通过既有 `recordInjectedHits(..., 'confirmed')` 写入 confirmed 命中分片，
 *     让小时归档按既有规则（含 rep_per_hour_cap / rep_cap）强化这些记忆——
 *     不在工具调用里直接改 INDEX/正文，也不因「被注入」「被工具返回」自动强化。
 *   - 未知 id 忽略（不写命中），由返回值如实计数。
 */
import { readIndex } from "../storage/repository.js";
import { recordInjectedHits } from "../adapters/hit-recorder.js";
import { recordUseReceipt } from "../adapters/usage-feedback.js";
import { USAGE_POLICY, appendRuntimeRecord, readRuntimeRecords, } from "../storage/runtime-store.js";
import { logRuntimeEvent } from "./runtime-log.js";
import { hashSessionId } from "./privacy.js";
function normalizeAt(value) {
    if (typeof value === 'string') {
        const ms = Date.parse(value);
        if (Number.isFinite(ms))
            return new Date(ms).toISOString();
    }
    return new Date().toISOString();
}
function normalizeRequestedIds(ids) {
    if (!Array.isArray(ids))
        return [];
    const out = [];
    const seen = new Set();
    for (const item of ids) {
        if (typeof item !== 'string')
            continue;
        const id = item.trim();
        if (id === '' || id.length > 200 || seen.has(id))
            continue;
        if (out.length >= 50)
            break;
        seen.add(id);
        out.push(id);
    }
    return out;
}
/** 记录使用回执并排队 confirmed 命中；永不因辅助写入失败而抛错。 */
export async function recordMemoryUse(input) {
    const at = normalizeAt(input.at);
    const requested = normalizeRequestedIds(input.ids);
    let recorded = [];
    let ignored = [...requested];
    try {
        const entries = await readIndex(input.root);
        const known = new Set(entries.map(entry => entry.id));
        recorded = requested.filter(id => known.has(id));
        ignored = requested.filter(id => !known.has(id));
    }
    catch {
        recorded = [];
        ignored = [...requested];
    }
    const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() !== ''
        ? input.sessionId.trim()
        : 'memory-use';
    const sessionHash = hashSessionId(sessionId);
    const source = typeof input.source === 'string' && input.source !== '' ? input.source.slice(0, 40) : 'memory_use';
    const turnId = typeof input.turnId === 'string' && input.turnId.trim() !== '' ? input.turnId.trim().slice(0, 200) : undefined;
    // 0) 显式回执同时写规范使用记录（.runtime/usage/usage-*.jsonl）并按其 (来源+轮次+ids) 幂等；
    //    local-answer 由 recall-source 另行写带证据的 usage 记录，这里不重复。
    let duplicate = false;
    if (recorded.length > 0 && source !== 'local-answer') {
        try {
            const canonical = await recordUseReceipt(input.root, {
                sessionId,
                ids: recorded,
                turnId: turnId ?? `anon-${at}`,
                at,
            });
            if (canonical.duplicate) {
                return { ok: true, ids: recorded, recorded: 0, ignored, duplicate: true, at };
            }
        }
        catch {
            // 规范 usage 记录失败：仍写本模块的 used 回执与 confirmed 命中（降级不影响工具结果）。
        }
    }
    // 1) 使用回执（不含正文，仅 id 与关联信息）。
    try {
        await appendRuntimeRecord(input.root, USAGE_POLICY, {
            v: 1,
            at,
            s: sessionHash,
            ...(turnId === undefined ? {} : { turn: turnId }),
            ...(typeof input.callId === 'string' && input.callId.trim() !== '' ? { callId: input.callId.trim().slice(0, 200) } : {}),
            ids: recorded,
            ignored: ignored.length,
            source,
        }, { now: new Date(at) });
    }
    catch {
        // 回执写失败不能影响工具结果；下面仍尽力写命中/日志。
    }
    // 2) 触发既有强化管线：仅针对确认使用且存在于 INDEX 的 id 写 confirmed 命中。
    let queuedHits = 0;
    if (recorded.length > 0) {
        try {
            queuedHits = await recordInjectedHits(input.root, sessionId, at, recorded.map(id => ({
                id,
                topic: '',
                summary: '',
                tags: [],
                strength: 0,
                match: 'summary',
                score: 0,
                clue: 'normal',
            })), 'confirmed');
        }
        catch {
            queuedHits = 0;
        }
    }
    // 3) 结构化运行日志：归因事件（只记 id 与计数，不记正文）。
    await logRuntimeEvent(input.root, {
        level: 'info',
        category: 'attribution',
        event: 'use.confirm',
        message: '确认实际使用记忆',
        at,
        ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
        ...(turnId === undefined ? {} : { turnId }),
        ...(typeof input.callId === 'string' ? { callId: input.callId } : {}),
        data: { count: recorded.length, ignored: ignored.length, ids: recorded, queuedHits },
    });
    return { ok: true, ids: recorded, recorded: recorded.length, ignored, duplicate, at };
}
/** 读取使用回执（供评测/审计/后续接线消费）；坏行跳过，按时间升序返回。 */
export async function readUsageReceipts(root, options = {}) {
    const days = typeof options.days === 'number' && Number.isFinite(options.days) && options.days > 0
        ? options.days
        : 30;
    let nowMs = Date.now();
    if (options.now instanceof Date && Number.isFinite(options.now.getTime()))
        nowMs = options.now.getTime();
    else if (typeof options.now === 'string' && Number.isFinite(Date.parse(options.now)))
        nowMs = Date.parse(options.now);
    const cutoff = nowMs - days * 86_400_000;
    const loaded = await readRuntimeRecords(root, USAGE_POLICY);
    const out = [];
    for (const envelope of loaded.records) {
        const value = envelope.value;
        if (value === null || typeof value !== 'object' || Array.isArray(value))
            continue;
        const record = value;
        if (record.v !== 1 || typeof record.at !== 'string')
            continue;
        const ms = Date.parse(record.at);
        if (!Number.isFinite(ms) || ms < cutoff)
            continue;
        if (!Array.isArray(record.ids) || !record.ids.every(id => typeof id === 'string'))
            continue;
        out.push({
            at: new Date(ms).toISOString(),
            sessionId: typeof record.s === 'string' ? record.s : '',
            ...(typeof record.turn === 'string' ? { turnId: record.turn } : {}),
            ...(typeof record.callId === 'string' ? { callId: record.callId } : {}),
            ids: record.ids,
            ignored: typeof record.ignored === 'number' && Number.isFinite(record.ignored) ? record.ignored : 0,
            source: typeof record.source === 'string' ? record.source : 'memory_use',
            ms,
        });
    }
    out.sort((left, right) => left.ms - right.ms);
    return out.map(({ ms: _ms, ...rest }) => rest);
}
