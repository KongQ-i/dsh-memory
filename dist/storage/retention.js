/**
 * 保留期清理（0.7.2）。
 *
 * `backup_keep_days` / `stream_keep_days` / `snapshot_keep_h` / `trash_days` 之前只是
 * 配置里的数字，没有任何运行时含义。这里把它们接到实际的过期清理上：在归档锁内、
 * 每轮小时归档提交之后调用，只删除插件自己产出的历史文件，不碰 INDEX/正文/pending。
 */
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { epochMillis } from "../core/time.js";
import { appendFileWithin } from "./containment.js";
import { pruneReceipts } from "./receipts.js";
import { advanceCursor, parseTransactionStem, readCursorHour } from "./transaction.js";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
function errorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
}
async function names(path) {
    try {
        return await readdir(path, { withFileTypes: true });
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return [];
        throw error;
    }
}
async function modifiedAt(path) {
    try {
        return (await stat(path)).mtimeMs;
    }
    catch {
        return Number.POSITIVE_INFINITY; // 读不到就保留，不误删
    }
}
async function pruneWhere(base, maxAgeMs, nowMs, filter = () => true) {
    let removed = 0;
    for (const entry of await names(base)) {
        if (!filter(entry))
            continue;
        const path = join(base, entry.name);
        const mtime = await modifiedAt(path);
        if (!Number.isFinite(mtime) || nowMs - mtime <= maxAgeMs)
            continue;
        try {
            await rm(path, { recursive: true, force: true });
            removed += 1;
        }
        catch {
            // 单份文件删不掉不影响本轮归档，下轮再试。
        }
    }
    return removed;
}
/**
 * 清理 `.txn`：只删**已被处理完**的残留，绝不删未提交的日志。
 *
 * 修之前这里无条件按 48 小时删除，会把 `reconcile` 状态下刻意留存的 journal 一起删掉，
 * 那些日志正是「绝不覆盖未知内容」的凭据。
 * 这里只删：孤儿 `.done`（提交标记残留）与其对应的 jsonl/meta；
 * 以及 stem 无法解析的垃圾文件。
 */
async function pruneTxn(root, base, maxAgeMs, nowMs) {
    let removed = 0;
    const listed = await names(base);
    const present = new Set(listed.map(entry => entry.name));
    const handled = new Set();
    const isStale = async (name) => {
        const mtime = await modifiedAt(join(base, name));
        return Number.isFinite(mtime) && nowMs - mtime > maxAgeMs;
    };
    /** 处理一个已提交事务的残留；只有确认可安全清理（未决 journal 不存在或已有 .done）才动。 */
    const pruneCommitted = async (stem) => {
        const journal = `${stem}.jsonl`;
        const metaName = `${stem}.meta`;
        const done = `${stem}.done`;
        const hasJournal = present.has(journal);
        const hasDone = present.has(done);
        if (hasJournal && !hasDone)
            return; // 未提交/待人工的 journal 是恢复凭据，绝不自动删。
        if (!hasDone && !hasJournal)
            return; // 只有 meta：保守保留。
        for (const name of [journal, metaName, done, `${stem}.claim`]) {
            if (present.has(name) && !(await isStale(name)))
                return; // 同事务任一文件尚未过期，整组保留，避免拆散恢复材料。
        }
        let advance;
        let metaMissing = false;
        try {
            const meta = JSON.parse(await readFile(join(base, metaName), 'utf8'));
            if (meta !== null && typeof meta === 'object' && typeof meta.advanceCursor === 'boolean')
                advance = meta.advanceCursor;
        }
        catch (error) {
            if (errorCode(error) === 'ENOENT')
                metaMissing = true;
            else
                return; // meta 坏了无法判断语义：保留。
        }
        // 旧格式（无 .meta）与归档（advanceCursor:true）在清理前必须先推进 cursor；
        // 非归档（remember/导入/整合）由 .meta 的 advanceCursor:false 明确排除。
        if (advance === true || (metaMissing && hasDone && !present.has(metaName))) {
            let hour;
            try {
                ({ hour } = parseTransactionStem(stem));
            }
            catch {
                return; // 名字无法解析的提交标记可能是人工证据：保留。
            }
            try {
                const cursor = await readCursorHour(root);
                if (cursor === null || epochMillis(cursor) < epochMillis(hour))
                    await advanceCursor(root, hour);
            }
            catch {
                return;
            }
        }
        for (const name of [done, journal, metaName, `${stem}.claim`]) {
            if (!present.has(name))
                continue;
            try {
                await rm(join(base, name), { force: true });
                present.delete(name);
                removed += 1;
            }
            catch {
                // 删不掉的单文件留待下轮；已推进的 cursor 不会回退。
            }
        }
    };
    // 先按 stem 分组处理已提交/遗留事务。
    const stems = new Set();
    for (const entry of listed) {
        const name = entry.name;
        if (name.endsWith('.claim')) {
            const stem = name.slice(0, -'.claim'.length);
            if (!present.has(`${stem}.jsonl`) && !present.has(`${stem}.meta`) && !present.has(`${stem}.done`)) {
                if (await isStale(name)) {
                    try {
                        await rm(join(base, name), { force: true });
                        removed += 1;
                    }
                    catch { /* 删除失败不影响本轮 */ }
                }
            }
            continue;
        }
        for (const ext of ['.jsonl', '.meta', '.done']) {
            if (name.endsWith(ext)) {
                stems.add(name.slice(0, -ext.length));
                break;
            }
        }
    }
    for (const stem of stems) {
        if (handled.has(stem))
            continue;
        handled.add(stem);
        try {
            await pruneCommitted(stem);
        }
        catch {
            // 单份残留清理失败不影响本轮归档。
        }
    }
    return removed;
}
export async function pruneRetention(root, config, now) {
    const nowMs = Date.parse(now);
    const removed = { backups: 0, shards: 0, journals: 0, trash: 0, quarantine: 0, expiredShards: 0, receipts: 0 };
    removed.backups = await pruneWhere(join(root, 'backups'), config.backup_keep_days * DAY_MS, nowMs, entry => entry.isDirectory());
    removed.journals = await pruneTxn(root, join(root, '.txn'), config.snapshot_keep_h * HOUR_MS, nowMs);
    removed.trash = await pruneWhere(join(root, 'trash'), config.trash_days * DAY_MS, nowMs);
    // hits/consumed 是两层目录：先按 session 展开，再逐分片判断。
    const consumedRoot = join(root, 'hits', 'consumed');
    for (const session of await names(consumedRoot)) {
        if (!session.isDirectory())
            continue;
        removed.shards += await pruneWhere(join(consumedRoot, session.name), config.stream_keep_days * DAY_MS, nowMs, entry => entry.isFile() && entry.name.endsWith('.log'));
    }
    // 坏分片隔离件（整份 .log + .reason.json 侧车）超过保留期后清理，只留审计计数；
    // 隔离时已在 reconcile.log 留过原因，不输出分片原文。
    const quarantineRoot = join(root, 'hits', 'quarantine');
    const keepMs = config.stream_keep_days * DAY_MS;
    for (const session of await names(quarantineRoot)) {
        if (!session.isDirectory())
            continue;
        for (const entry of await names(join(quarantineRoot, session.name))) {
            if (!entry.isFile())
                continue;
            const path = join(quarantineRoot, session.name, entry.name);
            const mtime = await modifiedAt(path);
            if (!Number.isFinite(mtime) || nowMs - mtime <= keepMs)
                continue;
            try {
                await rm(path, { force: true });
                removed.quarantine += 1;
            }
            catch {
                // 删不掉留待下轮。
            }
        }
    }
    // 未消费目录下超过保留期仍未被归档取走的孤儿/迟到分片：不能静默删有效命中，
    // 删除前把「会话/小时键/年龄」写进 reconcile.log 审计（不含命中原文）。
    const hitsRoot = join(root, 'hits');
    for (const session of await names(hitsRoot)) {
        if (!session.isDirectory() || session.name === 'consumed' || session.name === 'quarantine')
            continue;
        for (const entry of await names(join(hitsRoot, session.name))) {
            if (!entry.isFile() || !entry.name.endsWith('.log'))
                continue;
            const path = join(hitsRoot, session.name, entry.name);
            const mtime = await modifiedAt(path);
            if (!Number.isFinite(mtime) || nowMs - mtime <= keepMs)
                continue;
            const hourKey = entry.name.slice(0, -'.log'.length);
            try {
                await appendFileWithin(root, 'reconcile.log', `${now} hits-expired-pruned session=${session.name} hour=${hourKey} ageDays=${Math.floor((nowMs - mtime) / DAY_MS)}\n`);
                await rm(path, { force: true });
                removed.expiredShards += 1;
            }
            catch {
                // 审计写不进去就不删该分片，避免无记录删除。
            }
        }
    }
    // 事件回执账本按时间裁剪（admitted 模式长期只增不减）；只删超过保留期的旧回执，
    // 仍在保留期内的会话重放照旧去重。
    try {
        removed.receipts = await pruneReceipts(root, keepMs, nowMs);
    }
    catch {
        // 账本坏了/写失败不阻塞归档；保留原样比误删安全。
    }
    return removed;
}
