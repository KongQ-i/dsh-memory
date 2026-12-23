/**
 * 记忆调用遥测（2.6.0）。
 *
 * 统计单位是「对话轮次」：以真实 sessionId 的不可逆短哈希 + turnId（优先宿主真实
 * user message id）归组；每次记忆调用带 callId，同一 callId 幂等不双计。
 *
 * Token 口径 = 记忆归属的上下文消耗估算（与 storage/tokens.ts countTokens 同源）：
 *   - 自动注入：完整 renderRecall 文本（含 wrapper/提示）；
 *   - 记忆工具：该次返回给模型的文本 + 工具名/参数 JSON 的估算开销（固定 schema 不计）。
 * 不为「被注入/被工具返回」自动强化任何记忆；遥测只读统计。
 *
 * 落盘：`<memory_root>/.runtime/telemetry-YYYY-MM-DD.jsonl`（追加事件，读时重放聚合），
 * 每日/大小轮转、默认保留 30 天；坏行/坏记录跳过。写入失败一律吞掉，不影响召回与工具。
 */
import { randomUUID } from 'node:crypto';
import { countTokens } from "../storage/tokens.js";
import { TELEMETRY_POLICY, appendRuntimeRecord, readRuntimeRecords, } from "../storage/runtime-store.js";
import { hashSessionId, redactText, sanitizeError, sanitizePreview, } from "./privacy.js";
import { logRuntimeEvent } from "./runtime-log.js";
export const TELEMETRY_THRESHOLDS = Object.freeze({ warn: 3000, danger: 6000 });
export const TELEMETRY_RETENTION_DAYS = 30;
export const TELEMETRY_CALL_KINDS = Object.freeze([
    'auto_recall', 'tool_recall', 'tool_read', 'tool_ack', 'tool_logs',
]);
export function classifyAlert(memoryTokens) {
    if (typeof memoryTokens !== 'number' || !Number.isFinite(memoryTokens))
        return 'none';
    if (memoryTokens > TELEMETRY_THRESHOLDS.danger)
        return 'danger';
    if (memoryTokens > TELEMETRY_THRESHOLDS.warn)
        return 'warn';
    return 'none';
}
/** 工具调用参数开销估算：工具名 + 参数 JSON 文本（固定 schema 不计）。 */
export function estimateToolCallOverhead(toolName, args) {
    let serialized;
    try {
        serialized = args === undefined ? '{}' : JSON.stringify(args) ?? 'null';
    }
    catch {
        serialized = String(args);
    }
    return countTokens(`${typeof toolName === 'string' ? toolName : 'tool'}(${serialized})`);
}
function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function errorCode(error) {
    return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}
function normalizeAt(value) {
    if (typeof value === 'string') {
        const ms = Date.parse(value);
        if (Number.isFinite(ms))
            return new Date(ms).toISOString();
    }
    return new Date().toISOString();
}
function nonNegativeInt(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return null;
    return Math.floor(value);
}
function normalizeDurationMs(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        return 0;
    return Math.round(value * 1000) / 1000;
}
function normalizeIds(value) {
    if (!Array.isArray(value))
        return [];
    const out = [];
    const seen = new Set();
    for (const item of value) {
        if (typeof item !== 'string')
            continue;
        const id = item.trim();
        if (id === '' || id.length > 200 || seen.has(id))
            continue;
        if (out.length >= 64)
            break;
        seen.add(id);
        out.push(id);
    }
    return out;
}
function isCallKind(value) {
    return typeof value === 'string' && TELEMETRY_CALL_KINDS.includes(value);
}
function isDecision(value) {
    return value === 'injected' || value === 'zero' || value === 'skipped' || value === 'tool_only' || value === 'error';
}
function isTrigger(value) {
    return value === 'auto' || value === 'tool' || value === 'mixed' || value === 'none';
}
function isTurnStatus(value) {
    return value === 'completed' || value === 'active' || value === 'aborted' || value === 'unknown';
}
function shortHash(text) {
    return hashSessionId(text).slice(0, 8);
}
/** 进程内「会话短哈希 → 当前轮」索引，只用于补齐缺省 turnId；持久数据始终带显式 turnId。 */
const activeTurns = new Map();
const ACTIVE_TURN_TTL_MS = 2 * 60 * 60 * 1000;
function rememberActiveTurn(sessionHash, turnId, kind) {
    activeTurns.delete(sessionHash);
    activeTurns.set(sessionHash, { turnId, at: Date.now(), kind });
    while (activeTurns.size > 1024) {
        const oldest = activeTurns.keys().next().value;
        if (oldest === undefined)
            break;
        activeTurns.delete(oldest);
    }
}
function activeTurnOf(sessionHash, explicitOnly) {
    const entry = activeTurns.get(sessionHash);
    if (entry === undefined)
        return null;
    if (Date.now() - entry.at > ACTIVE_TURN_TTL_MS)
        return null;
    if (explicitOnly && entry.kind !== 'explicit')
        return null;
    return entry.turnId;
}
/** 从宿主消息数组里倒序取最近一条真实用户消息 id（`role=user` 且 `source.kind=user`）。 */
export function deriveTurnIdFromMessages(messages) {
    if (!Array.isArray(messages))
        return null;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index];
        if (!isRecord(message) || message.role !== 'user')
            continue;
        const source = message.source;
        if (!isRecord(source) || source.kind !== 'user')
            continue;
        if (typeof message.id === 'string' && message.id.trim() !== '')
            return message.id;
    }
    return null;
}
/** 从宿主 Session 对象（或带 deriveMessages 的对象）取当前轮真实用户消息 id。 */
export function resolveTurnIdFromSession(session) {
    if (!isRecord(session))
        return null;
    const derive = session.deriveMessages;
    if (typeof derive !== 'function')
        return null;
    try {
        const messages = derive.call(session);
        if (Array.isArray(messages))
            return deriveTurnIdFromMessages(messages);
    }
    catch {
        // 宿主历史读取失败：退回缺省 turnId，不影响工具/召回。
    }
    return null;
}
function resolveEventTurn(sessionHash, explicitTurnId, sessionLike) {
    if (typeof explicitTurnId === 'string' && explicitTurnId.trim() !== '')
        return { turnId: explicitTurnId.trim().slice(0, 200), kind: 'explicit' };
    const active = activeTurnOf(sessionHash, false);
    if (active !== null)
        return { turnId: active, kind: 'explicit' };
    const derived = resolveTurnIdFromSession(sessionLike);
    if (derived !== null)
        return { turnId: derived, kind: 'explicit' };
    return { turnId: `auto-${shortHash(`${sessionHash}:${normalizeAt(undefined)}`)}`, kind: 'fallback' };
}
function resolveToolTurn(sessionHash, explicitTurnId, sessionLike) {
    if (typeof explicitTurnId === 'string' && explicitTurnId.trim() !== '')
        return { turnId: explicitTurnId.trim().slice(0, 200), kind: 'explicit' };
    const derived = resolveTurnIdFromSession(sessionLike);
    if (derived !== null)
        return { turnId: derived, kind: 'explicit' };
    const active = activeTurnOf(sessionHash, false);
    if (active !== null)
        return { turnId: active, kind: 'explicit' };
    return { turnId: `auto-${shortHash(`${sessionHash}:${normalizeAt(undefined)}`)}`, kind: 'fallback' };
}
// ---------------------------------------------------------------- 进程内幂等去重
const pendingCallKeys = new Map();
const PENDING_CALL_TTL_MS = 10 * 60 * 1000;
function prunePending(now) {
    for (const [key, at] of pendingCallKeys) {
        if (now - at > PENDING_CALL_TTL_MS)
            pendingCallKeys.delete(key);
    }
    while (pendingCallKeys.size > 8192) {
        const oldest = pendingCallKeys.keys().next().value;
        if (oldest === undefined)
            break;
        pendingCallKeys.delete(oldest);
    }
}
async function appendCallIdempotent(root, sessionHash, record, callId) {
    const now = Date.now();
    prunePending(now);
    const key = `${root.toLowerCase()}\u0000${sessionHash}\u0000${callId}`;
    if (pendingCallKeys.has(key))
        return true; // 已写入或正在写入：幂等忽略，不双计。
    pendingCallKeys.set(key, now);
    try {
        await appendRuntimeRecord(root, TELEMETRY_POLICY, record);
        return true;
    }
    catch {
        pendingCallKeys.delete(key);
        return false;
    }
}
async function appendTelemetryEvent(root, record) {
    try {
        await appendRuntimeRecord(root, TELEMETRY_POLICY, record);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * 记录一次自动召回注入（完整注入块已实际进入上下文时调用）。
 * 永不抛错；返回是否成功持久化（失败不影响召回主流程）。
 */
export async function recordRecallInjection(input) {
    try {
        if (!isRecord(input) || typeof input.root !== 'string' || input.root.trim() === '')
            return false;
        if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '')
            return false;
        const root = input.root;
        const sessionHash = hashSessionId(input.sessionId);
        const at = normalizeAt(input.at ?? input.injectedAt);
        const resolution = resolveEventTurn(sessionHash, input.turnId, input.session);
        rememberActiveTurn(sessionHash, resolution.turnId, resolution.kind);
        const callId = typeof input.callId === 'string' && input.callId.trim() !== ''
            ? input.callId.trim().slice(0, 200)
            : `auto:${sessionHash}:${at}`;
        const renderedInput = typeof input.renderedText === 'string'
            ? input.renderedText
            : typeof input.rendered === 'string'
                ? input.rendered
                : typeof input.text === 'string' ? input.text : null;
        let ids = normalizeIds(input.ids);
        if (ids.length === 0 && Array.isArray(input.entries)) {
            ids = normalizeIds(input.entries.map(entry => (isRecord(entry) ? entry.id : undefined)));
        }
        const explicitTokens = nonNegativeInt(input.memoryTokens);
        const memoryTokens = explicitTokens !== null
            ? explicitTokens
            : countTokens(renderedInput ?? '');
        const returnedCount = nonNegativeInt(input.returnedCount) ?? ids.length;
        const queryPreview = sanitizePreview(input.query);
        const error = input.error === undefined || input.error === null
            ? null
            : sanitizeError(input.error, 120) || null;
        const call = {
            callId,
            at,
            kind: 'auto_recall',
            memoryTokens,
            returnedCount,
            durationMs: normalizeDurationMs(input.durationMs),
            hasMore: input.hasMore === true,
            truncated: input.truncated === true,
            degraded: input.degraded === true,
            error,
            ids,
        };
        const record = {
            v: 1, t: 'call', at, s: sessionHash, turn: resolution.turnId, call,
        };
        if (queryPreview !== '')
            record.q = queryPreview;
        return await appendCallIdempotent(root, sessionHash, record, callId);
    }
    catch {
        return false;
    }
}
/** 记录一次记忆工具调用（含分页/回执/日志工具）；同一 callId 幂等。永不抛错。 */
export async function recordMemoryToolCall(input) {
    try {
        if (!isRecord(input) || typeof input.root !== 'string' || input.root.trim() === '')
            return false;
        if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '')
            return false;
        if (!isCallKind(input.kind))
            return false;
        if (typeof input.toolName !== 'string' || input.toolName.trim() === '')
            return false;
        const root = input.root;
        const sessionHash = hashSessionId(input.sessionId);
        const at = normalizeAt(input.at);
        const resolution = resolveToolTurn(sessionHash, input.turnId, input.session);
        rememberActiveTurn(sessionHash, resolution.turnId, resolution.kind);
        const callId = typeof input.callId === 'string' && input.callId.trim() !== ''
            ? input.callId.trim().slice(0, 200)
            : `tool:${input.toolName}:${randomUUID().slice(0, 12)}`;
        const resultText = typeof input.resultText === 'string' ? input.resultText : '';
        const memoryTokens = countTokens(resultText) + estimateToolCallOverhead(input.toolName, input.args);
        const ids = normalizeIds(input.ids);
        const returnedCount = nonNegativeInt(input.returnedCount) ?? ids.length;
        const queryPreview = sanitizePreview(input.query);
        const error = input.error === undefined || input.error === null
            ? null
            : sanitizeError(input.error, 120) || null;
        const call = {
            callId,
            at,
            kind: input.kind,
            memoryTokens,
            returnedCount,
            durationMs: normalizeDurationMs(input.durationMs),
            hasMore: input.hasMore === true,
            truncated: input.truncated === true,
            degraded: input.degraded === true,
            error,
            ids,
        };
        const record = {
            v: 1, t: 'call', at, s: sessionHash, turn: resolution.turnId, call,
        };
        if (queryPreview !== '')
            record.q = queryPreview;
        return await appendCallIdempotent(root, sessionHash, record, callId);
    }
    catch {
        return false;
    }
}
/** 记录/更新一轮的召回判定（如零注入、跳过、错误）；同轮后续调用会合入同一轮次。 */
export async function updateRecallDecision(input) {
    try {
        if (!isRecord(input) || typeof input.root !== 'string' || input.root.trim() === '')
            return false;
        if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '')
            return false;
        if (!isDecision(input.decision))
            return false;
        if (input.trigger !== undefined && input.trigger !== null && !isTrigger(input.trigger))
            return false;
        const sessionHash = hashSessionId(input.sessionId);
        const at = normalizeAt(input.at);
        const resolution = resolveEventTurn(sessionHash, input.turnId, input.session);
        rememberActiveTurn(sessionHash, resolution.turnId, resolution.kind);
        const queryPreview = sanitizePreview(input.query);
        const record = {
            v: 1, t: 'decision', at, s: sessionHash, turn: resolution.turnId, decision: input.decision,
        };
        if (input.trigger !== undefined && input.trigger !== null)
            record.trigger = input.trigger;
        if (queryPreview !== '')
            record.q = queryPreview;
        const written = await appendTelemetryEvent(input.root, record);
        if (typeof input.reason === 'string' && input.reason.trim() !== '') {
            const ids = normalizeIds(input.ids);
            await logRuntimeEvent(input.root, {
                level: input.decision === 'error' ? 'error' : 'info',
                category: 'recall',
                event: `recall.${input.decision}`,
                message: `召回判定：${input.decision}（${input.reason.trim()}）`,
                at,
                sessionId: input.sessionId,
                ...(typeof input.turnId === 'string' && input.turnId !== '' ? { turnId: input.turnId } : {}),
                data: {
                    decision: input.decision,
                    ...(input.trigger !== undefined && input.trigger !== null ? { trigger: input.trigger } : {}),
                    reason: input.reason.trim(),
                    ...(ids.length > 0 ? { ids } : {}),
                },
            });
        }
        return written;
    }
    catch {
        return false;
    }
}
/** 标记一轮结束/中止/进行中，便于面板显示中断状态与结束时间。 */
export async function finishTurn(input) {
    try {
        if (!isRecord(input) || typeof input.root !== 'string' || input.root.trim() === '')
            return false;
        if (typeof input.sessionId !== 'string' || input.sessionId.trim() === '')
            return false;
        if (!isTurnStatus(input.status))
            return false;
        const sessionHash = hashSessionId(input.sessionId);
        const at = normalizeAt(input.at);
        const resolution = resolveEventTurn(sessionHash, input.turnId);
        if (input.status === 'active')
            rememberActiveTurn(sessionHash, resolution.turnId, 'explicit');
        const endedAt = input.status === 'completed' || input.status === 'aborted'
            ? normalizeAt(input.endedAt ?? input.at ?? at)
            : null;
        return await appendTelemetryEvent(input.root, {
            v: 1, t: 'turn', at, s: sessionHash, turn: resolution.turnId, status: input.status, endedAt,
        });
    }
    catch {
        return false;
    }
}
const EMPTY_SUMMARY = Object.freeze({
    turns: 0, calls: 0, memoryTokens: 0, over3000: 0, over6000: 0, estimated: true,
});
function failureResponse(generatedAt, problem) {
    return {
        ok: false, problem, generatedAt,
        thresholds: { warn: TELEMETRY_THRESHOLDS.warn, danger: TELEMETRY_THRESHOLDS.danger },
        retentionDays: TELEMETRY_RETENTION_DAYS,
        summary: EMPTY_SUMMARY, turns: [], hasMore: false, nextCursor: null,
    };
}
function parseDays(value) {
    if (value === undefined || value === null)
        return 30;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 30)
        throw new RangeError('days 必须是 1 到 30 的整数');
    return value;
}
function parseLimit(value) {
    if (value === undefined || value === null)
        return 30;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100)
        throw new RangeError('limit 必须是 1 到 100 的整数');
    return value;
}
function encodeTurnCursor(turn) {
    return Buffer.from(JSON.stringify({ v: 1, t: turn.startedAt, k: turn.key }), 'utf8').toString('base64url');
}
function decodeTurnCursor(before) {
    if (before === undefined || before === null || before === '')
        return null;
    if (typeof before !== 'string')
        throw new RangeError('before 游标无效');
    if (!/^[A-Za-z0-9_-]+$/.test(before))
        throw new RangeError('before 游标无效');
    let parsed;
    try {
        parsed = JSON.parse(Buffer.from(before, 'base64url').toString('utf8'));
    }
    catch {
        throw new RangeError('before 游标无效');
    }
    if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.t !== 'string' || typeof parsed.k !== 'string')
        throw new RangeError('before 游标无效');
    if (!Number.isFinite(Date.parse(parsed.t)) || parsed.k === '' || parsed.k.length > 512)
        throw new RangeError('before 游标无效');
    return { startedAt: new Date(Date.parse(parsed.t)).toISOString(), key: parsed.k };
}
function storedRecordMs(value) {
    if (typeof value !== 'string')
        return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
}
function getTurn(turns, sessionHash, turnId, atMs) {
    const key = `${sessionHash}\u0000${turnId}`;
    let turn = turns.get(key);
    if (turn === undefined) {
        turn = {
            key, turnId, sessionId: sessionHash,
            startedAtMs: atMs, calls: [], callMs: new Map(),
            qCandidates: [],
            explicitDecision: null, explicitDecisionAt: -Infinity,
            explicitTrigger: null, explicitTriggerAt: -Infinity,
            status: null, statusAt: -Infinity, endedAt: null,
            latestEventMs: atMs,
        };
        turns.set(key, turn);
    }
    if (atMs < turn.startedAtMs)
        turn.startedAtMs = atMs;
    if (atMs > turn.latestEventMs)
        turn.latestEventMs = atMs;
    return turn;
}
function addQueryCandidate(turn, raw, atMs) {
    if (typeof raw !== 'string' || raw === '')
        return;
    const preview = sanitizePreview(raw);
    if (preview !== '')
        turn.qCandidates.push({ ms: atMs, q: preview });
}
function replayCall(turns, seenCalls, record) {
    const atMs = storedRecordMs(record.at);
    if (atMs === null)
        return;
    if (typeof record.s !== 'string' || record.s === '' || typeof record.turn !== 'string' || record.turn === '')
        return;
    const call = record.call;
    if (!isRecord(call))
        return;
    if (typeof call.callId !== 'string' || call.callId === '' || !isCallKind(call.kind))
        return;
    const callKey = `${record.s}\u0000${call.callId}`;
    if (seenCalls.has(callKey))
        return;
    const callAtMs = storedRecordMs(call.at) ?? atMs;
    const callAt = new Date(callAtMs).toISOString();
    const memoryTokens = nonNegativeInt(call.memoryTokens) ?? 0;
    const returnedCount = nonNegativeInt(call.returnedCount) ?? 0;
    const durationMs = typeof call.durationMs === 'number' && Number.isFinite(call.durationMs) && call.durationMs >= 0
        ? Math.round(call.durationMs * 1000) / 1000
        : 0;
    const error = typeof call.error === 'string' && call.error !== '' ? redactText(call.error, 120) : null;
    const ids = normalizeIds(call.ids);
    seenCalls.add(callKey);
    const turn = getTurn(turns, record.s, record.turn, callAtMs);
    const projected = {
        callId: redactText(call.callId, 200),
        at: callAt,
        kind: call.kind,
        memoryTokens,
        returnedCount,
        durationMs,
        hasMore: call.hasMore === true,
        truncated: call.truncated === true,
        degraded: call.degraded === true,
        error,
        ids,
        alert: classifyAlert(memoryTokens),
    };
    turn.calls.push(projected);
    turn.callMs.set(projected.callId, callAtMs);
    addQueryCandidate(turn, record.q, atMs);
    if (atMs > turn.latestEventMs)
        turn.latestEventMs = atMs;
}
function replayDecision(turns, record) {
    const atMs = storedRecordMs(record.at);
    if (atMs === null || typeof record.s !== 'string' || record.s === '' || typeof record.turn !== 'string' || record.turn === '')
        return;
    if (!isDecision(record.decision))
        return;
    const turn = getTurn(turns, record.s, record.turn, atMs);
    if (atMs >= turn.explicitDecisionAt) {
        turn.explicitDecision = record.decision;
        turn.explicitDecisionAt = atMs;
    }
    if (isTrigger(record.trigger) && atMs >= turn.explicitTriggerAt) {
        turn.explicitTrigger = record.trigger;
        turn.explicitTriggerAt = atMs;
    }
    addQueryCandidate(turn, record.q, atMs);
}
function replayTurnStatus(turns, record) {
    const atMs = storedRecordMs(record.at);
    if (atMs === null || typeof record.s !== 'string' || record.s === '' || typeof record.turn !== 'string' || record.turn === '')
        return;
    if (!isTurnStatus(record.status))
        return;
    const turn = getTurn(turns, record.s, record.turn, atMs);
    if (atMs >= turn.statusAt) {
        turn.status = record.status;
        turn.statusAt = atMs;
        if (record.status === 'completed' || record.status === 'aborted') {
            const endedMs = storedRecordMs(record.endedAt) ?? atMs;
            turn.endedAt = new Date(endedMs).toISOString();
        }
        else {
            turn.endedAt = null;
        }
    }
    if (isDecision(record.decision) && atMs >= turn.explicitDecisionAt) {
        turn.explicitDecision = record.decision;
        turn.explicitDecisionAt = atMs;
    }
    if (isTrigger(record.trigger) && atMs >= turn.explicitTriggerAt) {
        turn.explicitTrigger = record.trigger;
        turn.explicitTriggerAt = atMs;
    }
    addQueryCandidate(turn, record.q, atMs);
}
function finalizeTurn(turn) {
    // 稳定排序：先按调用发生时间，同一毫秒内保持落盘/发生顺序。
    const calls = turn.calls
        .map((call, index) => ({ call, index, ms: turn.callMs.get(call.callId) ?? 0 }))
        .sort((left, right) => (left.ms - right.ms) || (left.index - right.index))
        .map(entry => entry.call);
    const autoCalls = calls.filter(call => call.kind === 'auto_recall');
    const toolCalls = calls.filter(call => call.kind !== 'auto_recall');
    let decision;
    if (autoCalls.length > 0) {
        const autoReturned = autoCalls.reduce((sum, call) => sum + call.returnedCount, 0);
        if (autoReturned > 0)
            decision = 'injected';
        else if (toolCalls.length > 0)
            decision = 'tool_only';
        else if (autoCalls.every(call => call.error !== null))
            decision = 'error';
        else
            decision = 'zero';
    }
    else if (calls.length > 0) {
        decision = calls.every(call => call.error !== null) ? 'error' : 'tool_only';
    }
    else {
        decision = turn.explicitDecision ?? 'skipped';
    }
    let trigger;
    if (autoCalls.length > 0 && toolCalls.length > 0)
        trigger = 'mixed';
    else if (autoCalls.length > 0)
        trigger = 'auto';
    else if (toolCalls.length > 0)
        trigger = 'tool';
    else
        trigger = turn.explicitTrigger ?? 'none';
    const memoryTokens = calls.reduce((sum, call) => sum + call.memoryTokens, 0);
    const returnedCount = calls.reduce((sum, call) => sum + call.returnedCount, 0);
    let status;
    let endedAt;
    if (turn.status !== null) {
        status = turn.status;
        if (status === 'completed' || status === 'aborted')
            endedAt = turn.endedAt ?? new Date(turn.latestEventMs).toISOString();
        else
            endedAt = null;
    }
    else if (calls.length > 0) {
        status = 'completed';
        let latestEnd = turn.latestEventMs;
        for (const call of calls) {
            const ms = (turn.callMs.get(call.callId) ?? 0) + call.durationMs;
            if (ms > latestEnd)
                latestEnd = ms;
        }
        endedAt = new Date(latestEnd).toISOString();
    }
    else {
        status = 'completed';
        endedAt = new Date(turn.latestEventMs).toISOString();
    }
    const earliestQ = [...turn.qCandidates].sort((left, right) => left.ms - right.ms)[0];
    const queryPreview = earliestQ === undefined ? '' : sanitizePreview(earliestQ.q);
    const result = {
        turnId: turn.turnId,
        sessionId: turn.sessionId,
        startedAt: new Date(turn.startedAtMs).toISOString(),
        endedAt,
        status,
        queryPreview,
        decision,
        trigger,
        totals: { calls: calls.length, memoryTokens, returnedCount },
        alert: classifyAlert(memoryTokens),
        calls,
    };
    return { turn: result, key: turn.key, startedAtMs: turn.startedAtMs };
}
function normalizeCursorInput(before) {
    return decodeTurnCursor(before);
}
/**
 * 聚合 + 分页返回遥测（供 HTTP 路由与测试直接调用）。
 * 参数非法抛 RangeError/TypeError；存储读取失败返回 ok:false 结构化结果。
 */
export async function getTelemetry(input) {
    if (!isRecord(input) || typeof input.root !== 'string' || input.root.trim() === '')
        throw new TypeError('root 必须是非空字符串');
    const days = parseDays(input.days);
    const limit = parseLimit(input.limit);
    const cursor = normalizeCursorInput(input.before);
    let nowDate;
    if (input.now instanceof Date && Number.isFinite(input.now.getTime()))
        nowDate = input.now;
    else if (typeof input.now === 'string' && Number.isFinite(Date.parse(input.now)))
        nowDate = new Date(Date.parse(input.now));
    else
        nowDate = new Date();
    const generatedAt = nowDate.toISOString();
    let loaded;
    try {
        loaded = await readRuntimeRecords(input.root, TELEMETRY_POLICY);
    }
    catch (error) {
        const symlink = errorCode(error) === 'symlink' || errorCode(error) === 'containment' || errorCode(error) === 'not-directory';
        return failureResponse(generatedAt, symlink ? '遥测存储路径不可用' : '遥测数据读取失败');
    }
    const turns = new Map();
    const seenCalls = new Set();
    for (const envelope of loaded.records) {
        const record = envelope.value;
        if (!isRecord(record) || record.v !== 1 || typeof record.t !== 'string')
            continue;
        if (record.t === 'call')
            replayCall(turns, seenCalls, record);
        else if (record.t === 'decision')
            replayDecision(turns, record);
        else if (record.t === 'turn')
            replayTurnStatus(turns, record);
    }
    const cutoffMs = nowDate.getTime() - days * 86_400_000;
    const finalized = [];
    for (const turn of turns.values()) {
        const item = finalizeTurn(turn);
        if (item.startedAtMs < cutoffMs)
            continue;
        finalized.push(item);
    }
    finalized.sort((left, right) => {
        if (left.startedAtMs !== right.startedAtMs)
            return right.startedAtMs - left.startedAtMs;
        return left.key < right.key ? 1 : left.key > right.key ? -1 : 0;
    });
    // summary 基于当前筛选范围（days 窗口内全部轮次，不受分页 limit/before 影响）。
    const summary = {
        turns: finalized.length,
        calls: finalized.reduce((sum, item) => sum + item.turn.totals.calls, 0),
        memoryTokens: finalized.reduce((sum, item) => sum + item.turn.totals.memoryTokens, 0),
        over3000: finalized.filter(item => item.turn.totals.memoryTokens > TELEMETRY_THRESHOLDS.warn).length,
        over6000: finalized.filter(item => item.turn.totals.memoryTokens > TELEMETRY_THRESHOLDS.danger).length,
        estimated: true,
    };
    let scoped = finalized;
    if (cursor !== null) {
        const cursorMs = Date.parse(cursor.startedAt);
        scoped = finalized.filter(item => {
            if (item.startedAtMs !== cursorMs)
                return item.startedAtMs < cursorMs;
            return item.key < cursor.key;
        });
    }
    const page = scoped.slice(0, limit);
    const hasMore = scoped.length > page.length;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last !== undefined
        ? encodeTurnCursor({ startedAt: last.turn.startedAt, key: last.key })
        : null;
    return {
        ok: true,
        generatedAt,
        thresholds: { warn: TELEMETRY_THRESHOLDS.warn, danger: TELEMETRY_THRESHOLDS.danger },
        retentionDays: TELEMETRY_RETENTION_DAYS,
        summary,
        turns: page.map(item => item.turn),
        hasMore,
        nextCursor,
    };
}
