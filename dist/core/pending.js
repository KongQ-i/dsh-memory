import { elapsedHours } from "./time.js";
export function recoverPending(entry, activeRunId) {
    return entry.status.kind === 'processing' && entry.status.runId !== activeRunId
        ? { ...entry, status: { kind: 'queued' } }
        : entry;
}
export function isPendingStale(entry, now, staleDays) {
    if (!Number.isFinite(staleDays) || staleDays < 0)
        throw new RangeError('过期天数无效');
    return elapsedHours(now, entry.queuedAt) >= staleDays * 24;
}
export function transitionPending(entry, next, runId) {
    if (entry.status.kind === 'processing' && entry.status.runId !== runId
        || next.kind === 'processing' && next.runId !== runId) {
        throw new Error('pending 所属事务不匹配');
    }
    const current = entry.status.kind;
    const allowed = (current === 'queued' || current === 'stale') && next.kind === 'processing'
        || current === 'processing' && (next.kind === 'consumed' || next.kind === 'queued')
        || current === 'queued' && next.kind === 'stale';
    if (!allowed)
        throw new Error(`无效 pending 状态流转: ${current} -> ${next.kind}`);
    return { ...entry, status: next };
}
