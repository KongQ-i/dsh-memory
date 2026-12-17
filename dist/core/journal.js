import { createHash } from 'node:crypto';
import { epochMillis } from "./time.js";
import { validatePathSegment, validateRelativePath } from "./validation.js";
export function hashContent(content) {
    return content === null ? null : createHash('sha256').update(content, 'utf8').digest('hex');
}
export function transactionFileStem(hour, archiveVersion) {
    epochMillis(hour);
    validatePathSegment(archiveVersion);
    return encodeURIComponent(`${hour}#${archiveVersion}`);
}
export function decideReplay(operation, currentContent) {
    validateRelativePath(operation.target);
    if (hashContent(operation.payload) !== operation.afterHash) {
        throw new Error('事务 payload 校验失败');
    }
    const currentHash = hashContent(currentContent);
    if (currentHash === operation.afterHash)
        return { kind: 'skip' };
    if (currentHash === operation.beforeHash)
        return { kind: 'apply', operation };
    return { kind: 'reconcile', target: operation.target };
}
export function decideFinalization(committed, hour, cursorHour) {
    const target = epochMillis(hour);
    const current = cursorHour === null ? null : epochMillis(cursorHour);
    if (!committed)
        return 'replay';
    // .done 与 cursor 之间可能崩溃；不能因提交标记存在就丢弃恢复信息。
    return current === null || current < target ? 'advance-cursor' : 'complete';
}
