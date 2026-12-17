export type InboxStatus = 'pending' | 'accepted' | 'rejected';
export interface InboxEntry {
    readonly id: string;
    readonly topic: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly confidence: string;
    readonly reason: string;
    readonly source: Record<string, unknown>;
    readonly status: InboxStatus;
    readonly createdAt: string;
}
export type InboxDraft = Omit<InboxEntry, 'id' | 'status' | 'createdAt'> & {
    readonly id?: string;
    readonly status?: InboxStatus;
    readonly createdAt?: string;
};
/**
 * inbox 的读-改-写必须在锁内完成：自动提取每 60 秒追加一次，
 * 面板随时可能接受/拒绝一条；两边并发时后写覆盖前写，会静默丢掉用户的决定或新候选。
 *
 * 用独立的锁目录而不是归档锁：归档可能持锁几十秒，inbox 写入不该被它挡下。
 */
export declare const INBOX_LOCK_DIR: string;
export declare const INBOX_STATUSES: readonly InboxStatus[];
export declare function parseInboxLine(line: string): InboxEntry;
export declare function readInbox(root: string): Promise<InboxEntry[]>;
export declare function renderInbox(entries: readonly InboxEntry[]): string;
export declare function writeInbox(root: string, entries: readonly InboxEntry[]): Promise<void>;
/** 待确认条目的内容指纹：id 不足以证明用户看到的内容未被替换时用它做条件更新。 */
export declare function inboxEntryDigest(entry: InboxEntry): string;
/**
 * 追加候选；同 topic 的 pending 会被新内容替换。
 *
 * 替换时生成新的 id（保留原 createdAt）：之前保留原 id 会让并发的「接受旧内容」
 * 在写完正式库后按同一个 id 把新来的未审阅内容一并标成 accepted（M4）。
 */
export declare function appendInbox(root: string, entry: InboxDraft): Promise<{
    entry: InboxEntry;
    replaced: boolean;
}>;
export declare function updateInboxStatus(root: string, id: string, status: InboxStatus, expectedDigest?: string): Promise<InboxEntry | null>;
export declare function removeInbox(root: string, id: string): Promise<boolean>;
export declare function pendingOf(entries: readonly InboxEntry[]): InboxEntry[];
/**
 * 收口 inbox：pending 永远保留，已处理的历史只留最近若干条。
 * 不清理的话，每提一次就多几行，一年后状态路由每次都要读一个大文件。
 */
export declare const INBOX_MAX_ENTRIES: number;
export declare function pruneInbox(root: string, limit?: number): Promise<number>;
