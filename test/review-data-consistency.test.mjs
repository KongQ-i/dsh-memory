/**
 * 代码审查数据一致性回归：
 * 1. 整合保留真实正文与 reason，不拿摘要冒充正文；
 * 2. 同轮准入 + 移冷/回收不会生成重复 body 操作导致 reconcile；
 * 3. planHour 同一条目不会既流转又被容量回收，moves 不会把 removals 的正文重新写回；
 * 4. consolidateOnFirstRun 可直接传阈值并透传；
 * 5. pending 重放再次 deferred 时保留原 queuedAt / session / runId。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { applyBodyChanges } from '../dist/storage/admit.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';
import { consolidateOnFirstRun, consolidateOnce } from '../dist/storage/consolidate-run.js';
import {
    parseBodyDocument, parseIndexTable, serializeBodyLine, serializeHitLine, serializeIndexTable,
} from '../dist/storage/format.js';
import { readPending, renderPending } from '../dist/storage/pending-store.js';
import { recoverTransactions } from '../dist/storage/transaction.js';

const NOW = '2026-12-07T10:00:00.000Z';
const OLD = '2026-12-05T00:00:00.000Z';
const RECENT = '2026-12-07T09:00:00.000Z';
const TAGS = ['测试', '样本', '回归'];

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}

function indexEntry(overrides = {}) {
    return {
        id: 'm-aaaaaaaaaaa',
        file: 'facts.md',
        zone: 'hot',
        tags: [...TAGS],
        lastReinforcedAt: OLD,
        rep: 0,
        confidence: '中',
        pin: false,
        fadeCandidateAt: null,
        fadedAt: null,
        createdAt: OLD,
        topic: '主题',
        summary: '摘要',
        ...overrides,
    };
}

function bodyLine(overrides = {}) {
    return {
        id: 'm-aaaaaaaaaaa',
        key: '主题',
        value: '正文',
        reason: '',
        tags: [...TAGS],
        eventAt: null,
        observedAt: OLD,
        updatedAt: OLD,
        ...overrides,
    };
}

async function seedConsolidationVault(root, entries, bodies) {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
    const byFile = { 'facts.md': [], 'faded.md': [] };
    for (const entry of entries) {
        const body = bodies.find(item => item.id === entry.id);
        if (body !== undefined) byFile[entry.file].push(body);
    }
    for (const [file, lines] of Object.entries(byFile)) {
        await writeFile(join(root, file), lines.map(line => `${serializeBodyLine(line)}\n`).join(''), 'utf8');
    }
}

test('整合保留真实正文与 reason，不拿摘要冒充正文', async () => {
    const root = await workdir('dsh-review-consolidate-body-');
    try {
        const survivor = indexEntry({
            id: 'm-aaaaaaaaaaa', rep: 3, lastReinforcedAt: NOW, createdAt: NOW,
            topic: '发布方式', summary: '发布前先跑校验再升版本号并重新打包并同步文档',
        });
        const removed = indexEntry({
            id: 'm-bbbbbbbbbbb', rep: 0, lastReinforcedAt: OLD, createdAt: NOW,
            topic: '发布方式', summary: '发布前重新打包',
        });
        const survivorBody = bodyLine({
            id: survivor.id, key: survivor.topic,
            value: '核心细节：先跑 verify，再升 patch 版本，最后用 pnpm pack 打包并更新 README 与安装脚本。',
            reason: '用户多次强调的发布流程', tags: [...TAGS], observedAt: NOW, updatedAt: NOW,
        });
        const removedBody = bodyLine({
            id: removed.id, key: removed.topic,
            value: '简单正文 B：发布前重新打包。',
            reason: '来自一次对话', tags: [...TAGS], observedAt: NOW, updatedAt: NOW,
        });
        await seedConsolidationVault(root, [survivor, removed], [survivorBody, removedBody]);

        const result = await consolidateOnce(root, { now: new Date(NOW), threshold: 0.9 });
        assert.equal(result.merged, 1);
        const rows = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'));
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, survivor.id);
        const bodies = parseBodyDocument(await readFile(join(root, 'facts.md'), 'utf8'));
        assert.equal(bodies.length, 1);
        assert.equal(bodies[0].value, survivorBody.value, '必须保留真实正文');
        assert.notEqual(bodies[0].value, survivor.summary, '不能拿摘要冒充正文');
        assert.equal(bodies[0].reason, survivorBody.reason, '不能清空真实 reason');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('整合按真实正文长度选正文来源，并保留幸存者 reason 与最长摘要', async () => {
    const root = await workdir('dsh-review-consolidate-richest-body-');
    try {
        const survivor = indexEntry({
            id: 'm-aaaaaaaaaaa', rep: 3, lastReinforcedAt: NOW, createdAt: NOW,
            topic: '发布方式', summary: '发布前先升版本号并重新打包并同步文档说明',
        });
        const removed = indexEntry({
            id: 'm-bbbbbbbbbbb', rep: 0, lastReinforcedAt: OLD, createdAt: NOW,
            topic: '发布方式', summary: '简短摘要',
        });
        const survivorBody = bodyLine({
            id: survivor.id, key: survivor.topic,
            value: '短正文 A。', reason: '幸存者的真实理由', tags: [...TAGS], observedAt: NOW, updatedAt: NOW,
        });
        const removedBody = bodyLine({
            id: removed.id, key: removed.topic,
            value: '更详细的正文 B：同步版本号、重新打包、核对安装物并清理旧包。',
            reason: '被合并条目的理由', tags: [...TAGS], observedAt: NOW, updatedAt: NOW,
        });
        await seedConsolidationVault(root, [survivor, removed], [survivorBody, removedBody]);

        const result = await consolidateOnce(root, { now: new Date(NOW), threshold: 0.9 });
        assert.equal(result.merged, 1);
        const rows = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'));
        assert.equal(rows[0].id, survivor.id);
        assert.equal(rows[0].summary, survivor.summary, '最长摘要口径保持不变');
        const bodies = parseBodyDocument(await readFile(join(root, 'facts.md'), 'utf8'));
        assert.equal(bodies[0].value, removedBody.value, '真实正文更长的那条内容被保留');
        assert.equal(bodies[0].reason, survivorBody.reason, '幸存者真实 reason 被保留');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('归档同轮准入 + 移冷只生成一份最终正文操作，不转 reconcile', async () => {
    const root = await workdir('dsh-review-archive-admit-fade-');
    try {
        const old = '2026-12-07T00:00:00.000Z';
        const candidateAt = '2026-12-07T08:00:00.000Z';
        const oldEntry = indexEntry({
            id: 'm-aaaaaaaaaaa', lastReinforcedAt: old, createdAt: old,
            fadeCandidateAt: candidateAt, fadedAt: null, zone: 'hot', file: 'facts.md',
            topic: '旧主题', summary: '旧摘要',
        });
        const oldBody = bodyLine({
            id: oldEntry.id, key: oldEntry.topic, value: '旧正文', reason: '',
            tags: [...TAGS], observedAt: old, updatedAt: old,
        });
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([oldEntry]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine(oldBody)}\n`, 'utf8');
        const config = resolveConfig({
            protect_hours: 0, fade_at_hours: 1, fade_cand_hours: 1, delete_at_hours: 24,
            fade_min_observe_hours: 0, memory_max_entries: 100,
        });
        const candidate = {
            key: '新主题', value: '新写入正文', reason: '', tags: ['测试', '新增', '样本'],
            confidence: '中', pin: false, event_at: null,
        };

        const outcome = await runHourlyArchive(root, {
            hour: NOW, now: NOW, config, runId: `${NOW}#admission-fade`, candidates: [candidate],
        });
        assert.equal(outcome.archive.counts.created, 1);
        assert.equal(outcome.archive.transitionCounts.fadedOut, 1);
        const rows = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'));
        const oldRow = rows.find(row => row.id === oldEntry.id);
        const newRow = rows.find(row => row.topic === '新主题');
        assert.ok(oldRow && newRow);
        assert.equal(oldRow.zone, 'faded');
        assert.equal(oldRow.file, 'faded.md');
        assert.equal(newRow.zone, 'hot');
        assert.equal(newRow.file, 'facts.md');

        const facts = parseBodyDocument(await readFile(join(root, 'facts.md'), 'utf8'));
        const faded = parseBodyDocument(await readFile(join(root, 'faded.md'), 'utf8'));
        assert.deepEqual(facts.map(body => body.id), [newRow.id], 'facts.md 只应留下新条目');
        assert.deepEqual(faded.map(body => body.id), [oldEntry.id], '旧条目正文应搬到 faded.md');
        assert.equal(facts[0].value, candidate.value);
        const recovery = await recoverTransactions(root);
        assert.deepEqual(recovery.reconciled, [], '不应留下需要人工 reconcile 的事务');
        assert.equal(recovery.recovered.length, 0);
        const txnFiles = await readdir(join(root, '.txn')).catch(() => []);
        assert.equal(txnFiles.filter(name => name.endsWith('.jsonl')).length, 0);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('applyBodyChanges：moves 跳过 removals，删除的正文不会被重新追加', () => {
    const bodyA = bodyLine({
        id: 'm-aaaaaaaaaaa', key: '将被删除', value: '这条正文应当彻底消失', reason: '原始理由', tags: [...TAGS],
    });
    const factsText = `${serializeBodyLine(bodyA)}\n`;
    const fromFacts = applyBodyChanges(
        { 'facts.md': factsText, 'faded.md': null },
        new Map([[bodyA.id, 'facts.md']]),
        new Map(), [], new Set([bodyA.id]), new Map([[bodyA.id, 'faded.md']]),
        new Map([[bodyA.id, bodyA]]),
    );
    assert.equal(fromFacts['facts.md'], '');
    assert.equal(String(fromFacts['faded.md'] ?? '').includes(bodyA.id), false, '被回收条目不得搬进 faded.md');

    const fromFaded = applyBodyChanges(
        { 'facts.md': '', 'faded.md': factsText },
        new Map([[bodyA.id, 'faded.md']]),
        new Map(), [], new Set([bodyA.id]), new Map([[bodyA.id, 'facts.md']]),
        new Map([[bodyA.id, bodyA]]),
    );
    assert.equal(fromFaded['facts.md'], '');
    assert.equal(String(fromFaded['faded.md'] ?? '').includes(bodyA.id), false, '被回收条目不得搬回 facts.md');
});

test('planHour/归档：容量回收与其它流转不重复作用于同一条目，不留孤儿正文', async () => {
    const root = await workdir('dsh-review-transform-trash-');
    try {
        const entries = [
            indexEntry({
                id: 'm-aaaaaaaaaaa', zone: 'faded', file: 'faded.md', rep: 1,
                lastReinforcedAt: OLD, fadedAt: OLD, createdAt: OLD,
                topic: '将被复活又回收', summary: '老冷记忆',
            }),
            indexEntry({
                id: 'm-bbbbbbbbbbb', zone: 'hot', file: 'facts.md', pin: true, rep: 1,
                lastReinforcedAt: OLD, createdAt: OLD, topic: '置顶一', summary: '置顶保留一',
            }),
            indexEntry({
                id: 'm-ccccccccccc', zone: 'hot', file: 'facts.md', pin: true, rep: 1,
                lastReinforcedAt: OLD, createdAt: OLD, topic: '置顶二', summary: '置顶保留二',
            }),
            indexEntry({
                id: 'm-ddddddddddd', zone: 'hot', file: 'facts.md', pin: true, rep: 1,
                lastReinforcedAt: OLD, createdAt: OLD, topic: '置顶三', summary: '置顶保留三',
            }),
            indexEntry({
                id: 'm-fffffffffff', zone: 'faded', file: 'faded.md', rep: 0,
                lastReinforcedAt: RECENT, fadedAt: RECENT, createdAt: RECENT,
                topic: '保护期内冷条', summary: '保护期内不动',
            }),
        ];
        const bodies = [
            bodyLine({
                id: 'm-aaaaaaaaaaa', key: '将被复活又回收', value: '这条正文应当随复活回到 facts.md',
                reason: '原始理由', tags: [...TAGS], observedAt: OLD, updatedAt: OLD,
            }),
            bodyLine({
                id: 'm-bbbbbbbbbbb', key: '置顶一', value: '置顶正文一', reason: '', tags: [...TAGS], observedAt: OLD, updatedAt: OLD,
            }),
            bodyLine({
                id: 'm-ccccccccccc', key: '置顶二', value: '置顶正文二', reason: '', tags: [...TAGS], observedAt: OLD, updatedAt: OLD,
            }),
            bodyLine({
                id: 'm-ddddddddddd', key: '置顶三', value: '置顶正文三', reason: '', tags: [...TAGS], observedAt: OLD, updatedAt: OLD,
            }),
            bodyLine({
                id: 'm-fffffffffff', key: '保护期内冷条', value: '保护期内的冷正文', reason: '',
                tags: [...TAGS], observedAt: RECENT, updatedAt: RECENT,
            }),
        ];
        const config = resolveConfig({
            memory_max_entries: 4, protect_hours: 24,
            fade_at_hours: 24, fade_cand_hours: 24, delete_at_hours: 999, fade_min_observe_hours: 0,
        });
        await mkdir(join(root, 'hits', 's1'), { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
        await writeFile(join(root, 'facts.md'), `${[bodies[1], bodies[2], bodies[3]].map(serializeBodyLine).join('\n')}\n`, 'utf8');
        await writeFile(join(root, 'faded.md'), `${[bodies[0], bodies[4]].map(serializeBodyLine).join('\n')}\n`, 'utf8');
        const hit = {
            session: 's1', id: 'm-aaaaaaaaaaa', injectedAt: NOW, match: 'exact', score: 5, clue: 'strong', stage: 'confirmed',
        };
        await writeFile(join(root, 'hits', 's1', '2026-12-07-10.log'), `${serializeHitLine(hit)}\n`, 'utf8');

        const outcome = await runHourlyArchive(root, {
            hour: NOW, now: NOW, config, runId: `${NOW}#transform-once`,
        });
        assert.equal(outcome.archive.transitionCounts.revived, 0, '被容量回收的条目不能再同时报告为复活');
        assert.equal(outcome.archive.transitionCounts.trashed, 1);
        const transitionIds = outcome.archive.transitions.map(transition => transition.id);
        assert.equal(new Set(transitionIds).size, transitionIds.length, '每个条目本轮最多一种流转');
        assert.ok(outcome.archive.transitions
            .filter(transition => transition.id === 'm-aaaaaaaaaaa')
            .every(transition => transition.kind === 'trash'), '容量回收取代该条目原来的复活流转');

        const rows = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'));
        assert.equal(rows.find(row => row.id === 'm-aaaaaaaaaaa'), undefined, '被回收条目不能再留在 INDEX');
        assert.equal(rows.length, 4, '总容量上限仍然生效');
        const facts = parseBodyDocument(await readFile(join(root, 'facts.md'), 'utf8'));
        const faded = parseBodyDocument(await readFile(join(root, 'faded.md'), 'utf8'));
        assert.deepEqual(facts.map(body => body.id).sort(), ['m-bbbbbbbbbbb', 'm-ccccccccccc', 'm-ddddddddddd'].sort());
        assert.deepEqual(faded.map(body => body.id), ['m-fffffffffff']);
        const allBodyIds = [...facts, ...faded].map(body => body.id);
        assert.equal(new Set(allBodyIds).size, allBodyIds.length, '正文行不能有孤儿或重复');
        assert.deepEqual(new Set(allBodyIds), new Set(rows.map(row => row.id)));
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

function consolidationPair() {
    return {
        entries: [
            indexEntry({
                id: 'm-aaaaaaaaaaa', rep: 1, lastReinforcedAt: NOW, createdAt: NOW,
                topic: '发布方式', summary: '发布前升版本号并重新打包',
            }),
            indexEntry({
                id: 'm-bbbbbbbbbbb', rep: 0, lastReinforcedAt: NOW, createdAt: NOW,
                topic: '发布方式约定', summary: '发布前同步版本号、重新打包、不留旧包',
            }),
        ],
        bodies: [
            bodyLine({
                id: 'm-aaaaaaaaaaa', key: '发布方式', value: '正文 A：先跑校验，再升版本号并重新打包。',
                reason: '用户约定', tags: [...TAGS], observedAt: NOW, updatedAt: NOW,
            }),
            bodyLine({
                id: 'm-bbbbbbbbbbb', key: '发布方式约定', value: '正文 B：发布前同步版本号、重新打包、不留旧包，并更新说明。',
                reason: '用户约定', tags: [...TAGS], observedAt: NOW, updatedAt: NOW,
            }),
        ],
    };
}

test('consolidateOnFirstRun 第三参可直接传 threshold，并兼容旧 Date 第三参/第四参 threshold', async () => {
    const roots = [];
    try {
        const make = async (prefix) => {
            const root = await workdir(prefix);
            roots.push(root);
            const pair = consolidationPair();
            await seedConsolidationVault(root, pair.entries, pair.bodies);
            return root;
        };

        // 这对条目相似度约 0.69：0.8 不应合并，0.5 应合并。
        const high = await make('dsh-review-threshold-high-');
        const highResult = await consolidateOnFirstRun(high, {}, 0.8);
        assert.equal(highResult.ran, true);
        assert.equal(highResult.merged, 0, '阈值 0.8 时不应合并相似度约 0.69 的条目');
        assert.equal(parseIndexTable(await readFile(join(high, 'INDEX.md'), 'utf8')).length, 2);

        const low = await make('dsh-review-threshold-low-');
        const lowResult = await consolidateOnFirstRun(low, {}, 0.5);
        assert.equal(lowResult.ran, true);
        assert.equal(lowResult.merged, 1, '阈值 0.5 时应合并');
        assert.equal(parseIndexTable(await readFile(join(low, 'INDEX.md'), 'utf8')).length, 1);

        const legacy = await make('dsh-review-threshold-legacy-');
        const legacyResult = await consolidateOnFirstRun(legacy, {}, new Date(NOW));
        assert.equal(legacyResult.merged, 1, '旧调用第三参传 Date 仍走默认阈值');

        const withDate = await make('dsh-review-threshold-date-');
        const withDateResult = await consolidateOnFirstRun(withDate, {}, new Date(NOW), 0.8);
        assert.equal(withDateResult.merged, 0, '传入 now 时第四参 threshold 仍生效');
    }
    finally {
        await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })));
    }
});

test('pending 重放再次 deferred 时保留原 queuedAt/session/runId，过期清理仍会生效', async () => {
    const root = await workdir('dsh-review-pending-retry-');
    try {
        const originalQueuedAt = '2026-12-05T00:00:00.000Z';
        const originalRunId = '2026-12-05T00:00:00.000Z#old';
        const candidate = {
            key: '待重放', value: '等配额恢复后再写', reason: '', tags: ['测试', '待办', '队列'],
            confidence: '中', pin: false, event_at: null,
        };
        const row = {
            candidate, status: { kind: 'queued' }, queuedAt: originalQueuedAt,
            session: 'orig-session', runId: originalRunId,
        };
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'pending.md'), renderPending([row]), 'utf8');
        const config = resolveConfig({ new_per_hour: 0, new_per_day: 0, memory_max_entries: 20 });

        await runHourlyArchive(root, {
            hour: NOW, now: NOW, config, runId: `${NOW}#audit-replay`,
        });
        const after = await readPending(root);
        assert.equal(after.length, 1);
        assert.equal(after[0].queuedAt, originalQueuedAt, 'queuedAt 不能被重置为本次归档时间');
        assert.equal(after[0].session, 'orig-session', 'session 归属不能被改成 archive');
        assert.equal(after[0].runId, originalRunId, '原 runId 不能被覆盖');
        assert.deepEqual(after[0].status, { kind: 'queued' });
        assert.equal(after[0].candidate.key, candidate.key);

        const later = '2026-12-13T10:00:00.000Z';
        const expired = await runHourlyArchive(root, {
            hour: later, now: later, config, runId: `${later}#audit-replay`,
        });
        assert.equal(expired.droppedStale, 1, '超过 pending_stale_days 的旧队列行必须被清理');
        assert.equal((await readPending(root)).length, 0);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
