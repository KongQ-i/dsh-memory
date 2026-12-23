/**
 * 阶段 1 回归：调度时序与 cursor 语义（1.3.7）。
 *
 * 修的是两个让「归档 / 强化 / 移冷 / 清理」整条链路失效的接线错误：
 *   1. 整点定时器归档的是「刚开始的那一小时」，上一小时的命中分片永远读不到；
 *   2. memory_remember / 导入提交事务时推进了归档 cursor，调度器因此跳过那一小时。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { archiveHour } from '../dist/core/time.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { importCandidatesBatch } from '../dist/storage/import-batch.js';
import { unlimitedImportConfig } from '../dist/import/apply.js';
import { appendHitLine, listHitShards } from '../dist/storage/hits.js';
import { readCursorHour } from '../dist/storage/transaction.js';
import { runDueArchives } from '../dist/plugin/scheduler.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function candidate(key, value, extra = {}) {
    return { key, value, reason: '', tags: ['t1', 't2', 't3'], confidence: '中', pin: false, event_at: null, ...extra };
}
function entry(id, topic, summary, ms, extra = {}) {
    const at = new Date(ms).toISOString();
    return {
        id, file: 'facts.md', zone: 'hot', tags: ['t1', 't2', 't3'],
        lastReinforcedAt: at, rep: 0, confidence: '中', pin: false,
        fadeCandidateAt: null, fadedAt: null, createdAt: at, topic, summary, ...extra,
    };
}
function body(id, topic, value, ms) {
    const at = new Date(ms).toISOString();
    return { id, key: topic, value, reason: '', tags: ['t1', 't2', 't3'], eventAt: null, observedAt: at, updatedAt: at };
}

test('调度器归档的是上一个已结束的整点，并消费那一小时的命中', async () => {
    const root = await workdir('dsh-fix1-sched-');
    try {
        const config = resolveConfig();
        const base = Date.parse('2026-12-07T10:00:00.000Z');
        const e = entry('m-aaa00000001', '被召回的记忆', '这条记忆在 10:30 被注入过', base - 5 * DAY);
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([e]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine(body('m-aaa00000001', '被召回的记忆', '这条记忆在 10:30 被注入过', base - 5 * DAY))}\n`, 'utf8');
        // 2.6.0「实际用过才强化」：只有 confirmed / used 阶段计入强化，injected 只留观测。
        await appendHitLine(root, {
            session: 's1', id: 'm-aaa00000001', injectedAt: '2026-12-07T10:30:00.000Z',
            match: 'exact', score: 3, clue: 'normal', stage: 'confirmed',
        });

        // 11:00:01 触发：必须归档 10 点，而不是刚开始的 11 点。
        const tick = await runDueArchives(root, config, { now: '2026-12-07T11:00:01.000Z', clockStable: true });
        assert.deepEqual(tick.hours, ['2026-12-07T10:00:00.000Z']);
        assert.equal(await readCursorHour(root), '2026-12-07T10:00:00.000Z');

        const index = await readFile(join(root, 'INDEX.md'), 'utf8');
        const row = index.split('\n').find(line => line.includes('m-aaa00000001'));
        assert.ok(row, '条目仍在');
        assert.equal(row.split('|')[6].trim(), '1', '命中必须让 rep 前进');
        assert.deepEqual(await listHitShards(root, 's1'), [], '分片必须被消费');
        assert.ok((await readdir(join(root, 'hits', 'consumed', 's1'))).includes('2026-12-07-10.log'));
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('memory_remember 不推进归档 cursor，所在小时仍会被归档', async () => {
    const root = await workdir('dsh-fix1-remember-');
    try {
        const config = resolveConfig();
        const outcome = await rememberCandidate(root, candidate('主题A', '值A'), {
            now: '2026-12-07T10:30:00.000Z', runId: 'run-1', config,
        });
        assert.equal(outcome.kind, 'created');
        assert.equal(await readCursorHour(root), null, '单条写入不是归档，cursor 必须保持为空');

        const tick = await runDueArchives(root, config, { now: '2026-12-07T11:00:01.000Z', clockStable: true });
        assert.deepEqual(tick.hours, ['2026-12-07T10:00:00.000Z'], '10 点这一小时不能被跳过');
        assert.equal(await readCursorHour(root), '2026-12-07T10:00:00.000Z');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('批量导入不推进归档 cursor', async () => {
    const root = await workdir('dsh-fix1-import-');
    try {
        const config = unlimitedImportConfig(resolveConfig());
        const outcome = await importCandidatesBatch(root, [candidate('主题1', '值1'), candidate('主题2', '值2')], {
            now: '2026-12-07T10:30:00.000Z', runId: 'import-1', config,
        });
        assert.equal(outcome.created, 2);
        assert.equal(await readCursorHour(root), null, '导入不是归档，cursor 必须保持为空');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('落后多个小时时逐小时补跑，当前小时不会被提前归档', async () => {
    const root = await workdir('dsh-fix1-catchup-');
    try {
        const config = resolveConfig();
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'cursor.json'), `${JSON.stringify({ last_hour: '2026-12-07T06:00:00.000Z' })}\n`, 'utf8');
        const tick = await runDueArchives(root, config, { now: '2026-12-07T11:00:01.000Z', clockStable: true });
        assert.deepEqual(tick.hours, [
            '2026-12-07T07:00:00.000Z', '2026-12-07T08:00:00.000Z', '2026-12-07T09:00:00.000Z',
            '2026-12-07T10:00:00.000Z',
        ]);
        assert.equal(tick.truncated, 0);
        assert.equal(await readCursorHour(root), '2026-12-07T10:00:00.000Z');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('补跑超过 48 小时上限时报告缺口而不是静默停止', async () => {
    const root = await workdir('dsh-fix1-trunc-');
    try {
        const config = resolveConfig();
        await mkdir(root, { recursive: true });
        const cursor = new Date(Date.parse('2026-12-07T10:00:00.000Z') - 72 * HOUR).toISOString();
        await writeFile(join(root, 'cursor.json'), `${JSON.stringify({ last_hour: cursor })}\n`, 'utf8');
        const tick = await runDueArchives(root, config, { now: '2026-12-07T11:00:01.000Z', clockStable: true });
        assert.equal(tick.hours.length, 48);
        assert.equal(tick.truncated, 72 - 48, '未执行的 24 小时必须被报告');
        const report = await readFile(join(root, 'decay-report.md'), 'utf8');
        assert.match(report, /gap 71/, '第一轮报告必须带上完整缺口');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('被污染的 cursor（落在未来）会自愈并重跑该小时', async () => {
    const root = await workdir('dsh-fix1-poison-');
    try {
        const config = resolveConfig();
        await mkdir(root, { recursive: true });
        // 1.3.6 的 memory_remember 把 cursor 推到了「当前小时」甚至更晚。
        await writeFile(join(root, 'cursor.json'), `${JSON.stringify({ last_hour: '2026-12-07T12:00:00.000Z' })}\n`, 'utf8');
        const tick = await runDueArchives(root, config, { now: '2026-12-07T11:00:01.000Z', clockStable: true });
        assert.equal(tick.healedCursor, '2026-12-07T12:00:00.000Z', '必须报告被污染的原值');
        assert.deepEqual(tick.hours, ['2026-12-07T10:00:00.000Z'], '必须重跑最后一个已结束的小时');
        assert.equal(await readCursorHour(root), '2026-12-07T10:00:00.000Z', 'cursor 回到正确位置');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('归档目标小时取整正确：整点整秒触发也归档上一小时', async () => {
    const root = await workdir('dsh-fix1-boundary-');
    try {
        const config = resolveConfig();
        await mkdir(root, { recursive: true });
        const tick = await runDueArchives(root, config, { now: '2026-12-07T11:00:00.000Z', clockStable: true });
        assert.deepEqual(tick.hours, ['2026-12-07T10:00:00.000Z']);
        assert.equal(archiveHour('2026-12-07T11:00:00.000Z'), '2026-12-07T11:00:00.000Z');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
