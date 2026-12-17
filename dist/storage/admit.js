/**
 * 候选准入（v6 §6.4 第 6 步）：把配额内的候选变成正文行与 INDEX 行。
 *
 * 只产出事务计划，不直接写盘——提交由调用方用 `storage/transaction.ts` 完成，
 * 这样配额、pending 回写、报告计数与正文/索引属于同一个事务。
 *
 * 更新时旧值会写进 `reconcile.log` 留痕；若旧值命中敏感扫描，只记哈希，不留原文。
 */
import { randomUUID } from 'node:crypto';
import { resolveConfig } from "../config.js";
import { applyQuota, classifyCandidates } from "../core/classify.js";
import { hashContent } from "../core/journal.js";
import { assertFieldLengths } from "../security/policy.js";
import { countBodyLines } from "./bodies.js";
import { parseBodyDocument, serializeBodyLine, serializeIndexTable } from "./format.js";
import { renderPending } from "./pending-store.js";
import { assertClean, scanText } from "./scan.js";
const BODY_FILES = ['facts.md', 'faded.md'];
const FACTS = 'facts.md';
function defaultId() {
    return `m-${randomUUID().replace(/-/g, '').slice(0, 11)}`;
}
function oldValueTrace(id, key, value, now) {
    const detail = scanText(value, 'value').length > 0 ? 'masked' : value.slice(0, 60);
    return `${now} update ${id} key=${key} old=${detail}\n`;
}
/** 逐行替换/追加/删除，保持每个文件原有行序。 */
function rewriteBody(text, replacements, additions, removals = new Set()) {
    const replaced = new Set();
    const lines = text.split('\n').map(raw => {
        const line = raw.trim();
        if (!line.startsWith('- ['))
            return raw;
        const parsed = parseBodyDocument(line)[0];
        if (parsed === undefined)
            return raw;
        // 删除优先：trash 的条目必须真的从正文里消失，否则行数永远不降。
        if (removals.has(parsed.id))
            return null;
        const replacement = replacements.get(parsed.id);
        if (replacement === undefined)
            return raw;
        replaced.add(parsed.id);
        return serializeBodyLine(replacement);
    }).filter(line => line !== null);
    for (const body of additions) {
        if (replaced.has(body.id))
            continue;
        lines.push(serializeBodyLine(body));
    }
    const result = lines.map(line => line.trimEnd()).filter(line => line !== '').join('\n');
    return result === '' ? '' : `${result}\n`;
}
/**
 * 按条目所在文件重写正文：支持替换、新增、删除，以及把条目搬到另一个文件。
 *
 * `moves` 把 id 映射到目标文件：移冷（hot → faded）时正文行必须真的搬过去，
 * 之前只改 INDEX 的「区」，正文永远留在 facts.md，冷区文件列指向不存在的 faded.md。
 * `bodyById` 提供搬家所需的原始正文行。
 */
export function applyBodyChanges(before, fileOf, replacements, additions, removals, moves, bodyById = new Map()) {
    const after = { ...before };
    for (const file of BODY_FILES) {
        const fileReplacements = new Map([...replacements]
            .filter(([id]) => (fileOf.get(id) ?? FACTS) === file));
        const fileAdditions = file === FACTS ? additions : [];
        const fileRemovals = new Set([...removals].filter(id => (fileOf.get(id) ?? FACTS) === file));
        if (fileReplacements.size === 0 && fileAdditions.length === 0 && fileRemovals.size === 0)
            continue;
        after[file] = rewriteBody(before[file] ?? '', fileReplacements, fileAdditions, fileRemovals);
    }
    // 搬到另一个文件的条目：先从源文件删掉，再追加到目标文件。
    const movedIn = new Map();
    for (const [id, target] of moves) {
        // 同轮被回收的条目不得再搬到目标文件，否则 INDEX 已删而正文留成孤儿行。
        if (removals.has(id))
            continue;
        if (target === (fileOf.get(id) ?? FACTS))
            continue;
        const body = replacements.get(id) ?? bodyById.get(id);
        if (body === undefined)
            continue;
        const list = movedIn.get(target) ?? [];
        list.push(body);
        movedIn.set(target, list);
        const source = fileOf.get(id) ?? FACTS;
        const text = after[source] ?? '';
        const stripped = text.split('\n')
            .filter(line => !line.trim().startsWith(`- [${id}]`))
            .join('\n');
        const trimmed = stripped.split('\n').filter(line => line.trim() !== '').join('\n');
        after[source] = trimmed === '' ? '' : `${trimmed}\n`;
    }
    for (const [target, list] of movedIn) {
        const text = after[target] ?? '';
        const extra = list.map(body => serializeBodyLine(body)).join('\n');
        const merged = [text.replace(/\n+$/, ''), extra].filter(part => part !== '').join('\n');
        after[target] = merged === '' ? '' : `${merged}\n`;
    }
    return after;
}
function bodyTexts(input) {
    if (input.bodyTexts && typeof input.bodyTexts === 'object')
        return { [FACTS]: input.bodyTexts[FACTS] ?? null, 'faded.md': input.bodyTexts['faded.md'] ?? null };
    return { [FACTS]: input.bodyText ?? null, 'faded.md': null };
}
export function planAdmit(input, options) {
    const config = resolveConfig(options.config);
    // 写入侧统一做敏感信息与长度校验：memory_remember、导入与 pending 重放都经过这里。
    // 标签也必须扫：之前只扫 key/value/reason，一个 gh?_… 放进标签就能原样落盘，
    // 之后每次召回都会把它注入对话。
    for (const candidate of options.candidates) {
        assertClean({
            key: candidate.key,
            value: candidate.value,
            reason: candidate.reason,
            ...Object.fromEntries(candidate.tags.map((tag, index) => [`tags[${index}]`, tag])),
        });
        assertFieldLengths(candidate, config.max_field_chars);
    }
    const existing = input.entries.flatMap(entry => {
        const body = input.bodies.find(candidate => candidate.id === entry.id);
        return body === undefined ? [] : [{ entry, body }];
    });
    const classified = classifyCandidates(options.candidates, existing);
    const quota = applyQuota(classified, config, options.usage ?? { hour: 0, day: 0 });
    // 热区拥堵只该拦住「新增」：新增会占一行新记忆，而坐实一条已有记忆的更新
    // 不增加行数。整轮清空会让本可就地更新的记忆被塞进 pending，等待期间
    // 召回读到的仍是旧值。
    const paused = options.paused === true;
    const accepted = paused ? quota.accepted.filter(item => item.kind !== 'created') : quota.accepted;
    const deferred = paused
        ? [...classified.filter(item => item.kind === 'created'), ...quota.deferred.filter(item => item.kind !== 'created')]
        : quota.deferred;
    const idFor = options.idFor ?? (() => defaultId());
    const additions = [];
    const replacements = new Map();
    // 输入可能是调用方的 Map：保持同一引用，后续 fileOf 查询才会看到新条目。
    const fileOf = (input.fileOf ?? new Map());
    const nextEntries = [...input.entries];
    const traces = [];
    const capacityDeferred = [];
    const createdIds = [];
    const updatedIds = [];
    const bodiesById = new Map(input.bodies.map(body => [body.id, body]));
    // facts_max_lines 是准入硬上限：超限时本轮新增退回 pending，而不是把正文撑爆。
    // memory_max_entries 是总容量天花板：INDEX 条数顶到它时同样退回 pending，
    // 否则热区/正文各自没满，总条数却能无限增长。
    const before = bodyTexts(input);
    let factsLines = countBodyLines(before).facts;
    let totalEntries = input.entries.length;
    let created = 0;
    let updated = 0;
    for (const item of accepted) {
        if (item.kind === 'duplicate')
            continue;
        const { candidate } = item;
        if (item.kind === 'created') {
            if (factsLines >= config.facts_max_lines || totalEntries >= config.memory_max_entries) {
                capacityDeferred.push(item);
                continue;
            }
            factsLines += 1;
            totalEntries += 1;
            const id = idFor(candidate);
            const body = {
                id,
                key: candidate.key,
                value: candidate.value,
                reason: candidate.reason,
                tags: candidate.tags,
                eventAt: candidate.event_at,
                observedAt: options.now,
                updatedAt: options.now,
            };
            additions.push(body);
            bodiesById.set(id, body);
            fileOf.set(id, FACTS);
            nextEntries.push({
                id, file: FACTS, zone: 'hot', tags: candidate.tags,
                lastReinforcedAt: options.now, rep: 0, confidence: candidate.confidence,
                pin: candidate.pin, fadeCandidateAt: null, fadedAt: null,
                createdAt: options.now, topic: candidate.key, summary: candidate.value,
            });
            createdIds.push(id);
            created += 1;
            continue;
        }
        const targetId = item.existingId;
        const old = targetId === null ? undefined : input.bodies.find(body => body.id === targetId);
        const entryIndex = targetId === null ? -1 : nextEntries.findIndex(entry => entry.id === targetId);
        if (targetId === null || old === undefined || entryIndex < 0)
            continue;
        const updatedBody = {
            ...old,
            value: candidate.value,
            reason: candidate.reason,
            tags: candidate.tags,
            eventAt: candidate.event_at ?? old.eventAt,
            updatedAt: options.now,
        };
        replacements.set(targetId, updatedBody);
        bodiesById.set(targetId, updatedBody);
        updatedIds.push(targetId);
        nextEntries[entryIndex] = {
            ...nextEntries[entryIndex],
            summary: candidate.value,
            confidence: candidate.confidence,
            // 置顶不能被一次普通更新抹掉：memory_remember 默认 pin=false，
            // 直接覆盖会让「置顶」只生效一次，之后照常参与移冷与删除。
            pin: candidate.pin === true ? true : nextEntries[entryIndex].pin,
            tags: candidate.tags,
            // 用户确认 D1「以最新记忆为主」：写入新值视为刚更新的新鲜记忆，
            // 刷新衰减龄并清掉旧的移冷候选，避免新值一落盘就按旧龄被移冷/删除。
            lastReinforcedAt: options.now,
            rep: 0,
            fadeCandidateAt: null,
        };
        traces.push(oldValueTrace(targetId, old.key, old.value, options.now));
        updated += 1;
    }
    // pending 行数硬上限：队列满时拒绝新来的候选入队，已有队列行原样保留。
    // 用户确认 D2：不淘汰旧数据；被拒候选通过返回值与 reconcile.log 明确报告。
    let pendingRows = [...input.pending];
    const allDeferred = [...deferred, ...capacityDeferred];
    // 已经在队列里的候选不再重新入队：原样保留（连同原 queuedAt / session / runId）。
    const alreadyQueued = new Set(input.pending.map(row => `${row.candidate.key}\u0000${row.candidate.value}`));
    const retryByKey = new Map((options.retryRows ?? []).map(row => [
        `${row.candidate.key}\u0000${row.candidate.value}`,
        row,
    ]));
    const queuedDeferred = [];
    const rejectedPending = [];
    for (const item of allDeferred) {
        const key = `${item.candidate.key}\u0000${item.candidate.value}`;
        if (alreadyQueued.has(key)) {
            queuedDeferred.push(item);
            continue;
        }
        const previous = retryByKey.get(key);
        if (previous === undefined && pendingRows.length >= config.max_pending_rows) {
            rejectedPending.push(item);
            continue;
        }
        pendingRows.push(previous === undefined
            ? {
                candidate: item.candidate,
                status: { kind: 'queued' },
                queuedAt: options.now,
                session: options.session ?? 'archive',
                runId: options.runId,
            }
            : {
                candidate: item.candidate,
                status: { kind: 'queued' },
                queuedAt: previous.queuedAt,
                session: previous.session,
                runId: previous.runId,
            });
        queuedDeferred.push(item);
    }
    const indexAfter = nextEntries.length === 0 ? null : serializeIndexTable(nextEntries);
    // 归档阶段的状态流转（移冷 / 拥挤降级 / 删除）也要落到正文：
    // 之前只改 INDEX，正文行留着占 facts_max_lines 名额，报告却写「删除 N」。
    const removals = options.removals ?? new Set();
    const moves = options.moves ?? new Map();
    const after = { ...before };
    if (created + updated > 0 || removals.size > 0 || moves.size > 0) {
        const bodyById = new Map(input.bodies.map(body => [body.id, body]));
        const next = applyBodyChanges(before, fileOf, replacements, additions, removals, moves, bodyById);
        for (const file of BODY_FILES)
            after[file] = next[file] ?? null;
    }
    // 空队列也必须写回空文件：返回 null 会让事务跳过该目标，旧 queued 行永远留在盘上。
    const pendingAfter = renderPending(pendingRows);
    const auditLines = rejectedPending.length === 0
        ? []
        : [`${options.now} pending-full rejected=${rejectedPending.length} runId=${options.runId}\n`];
    const reconcileAfter = traces.length === 0 && auditLines.length === 0
        ? input.reconcileText
        : `${input.reconcileText ?? ''}${auditLines.join('')}${traces.join('')}`;
    const operations = [];
    const push = (phase, target, original, updatedText) => {
        if (updatedText === null || updatedText === original)
            return;
        // 原本就没有 pending.md 且本次仍为空时，不必产生一个空文件写入。
        if (target === 'pending.md' && updatedText === '' && (original === null || original === ''))
            return;
        operations.push({
            sequence: operations.length + 1, phase, target,
            beforeHash: hashContent(original), afterHash: hashContent(updatedText), payload: updatedText,
        });
    };
    push('index', 'INDEX.md', input.indexText, indexAfter);
    for (const file of BODY_FILES)
        push('body', file, before[file] ?? null, after[file] ?? null);
    push('pending', 'pending.md', input.pendingText, pendingAfter);
    push('report', 'reconcile.log', input.reconcileText, reconcileAfter);
    return {
        transaction: { runId: options.runId, hour: options.hour, archiveVersion: '1', operations },
        entries: nextEntries,
        counts: { created, updated, conflicted: 0 },
        deferred: queuedDeferred,
        rejectedPending,
        duplicated: accepted.filter(item => item.kind === 'duplicate').length,
        createdIds,
        updatedIds,
        bodiesById,
    };
}
