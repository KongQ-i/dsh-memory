/**
 * 阶段 2a 回归：pending 队列不再静默丢行（1.3.7）。
 *
 * 修之前：archive-run 传空基线给 planAdmit，本轮没轮到重放的 queued 行
 * 连同排队顺序一起消失，`droppedStale` 报 0，用户看到的只是「记忆没了」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { renderPending, readPending } from '../dist/storage/pending-store.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';

const NOW = '2026-12-07T10:00:00.000Z';
const HOUR = '2026-12-07T10:00:00.000Z';

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function pendingRow(i, queuedAt = NOW) {
    return {
        candidate: {
            key: `主题${i}`, value: `第 ${i} 条待重放内容，足够长`, reason: '',
            tags: ['t1', 't2', 't3'], confidence: '中', pin: false, event_at: null,
        },
        status: { kind: 'queued' }, queuedAt, session: 'archive', runId: 'r1',
    };
}

test('超出 batch_total 的 queued 行必须留在队列里', async () => {
    const root = await workdir('dsh-fix2a-carry-');
    try {
        const config = resolveConfig({ batch_total: 8, new_per_hour: 8, new_per_day: 48 });
        await mkdir(root, { recursive: true });
        const rows = Array.from({ length: 30 }, (_, i) => pendingRow(i));
        await writeFile(join(root, 'pending.md'), renderPending(rows), 'utf8');

        const outcome = await runHourlyArchive(root, {
            hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {},
        });

        assert.equal(outcome.consumedPending, 8, '本轮只重放 batch_total 条');
        const after = await readPending(root);
        assert.equal(after.length, 22, '30 条里未重放的 22 条必须原样保留');
        const keys = new Set(after.map(row => row.candidate.key));
        for (let i = 8; i < 30; i += 1)
            assert.ok(keys.has(`主题${i}`), `主题${i} 不能丢`);
        for (const row of after)
            assert.equal(row.queuedAt, NOW, 'queuedAt 必须保持原值，否则过期判定永远不触发');
        assert.equal(outcome.rejectedOverflow, 0);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('多轮归档最终把队列清空，且每轮都保留未轮到的行', async () => {
    const root = await workdir('dsh-fix2a-drain-');
    try {
        const config = resolveConfig({ batch_total: 8, new_per_hour: 8, new_per_day: 48 });
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'pending.md'), renderPending(Array.from({ length: 20 }, (_, i) => pendingRow(i))), 'utf8');
        const sizes = [];
        for (let round = 0; round < 3; round += 1) {
            const hour = new Date(Date.parse(HOUR) + round * 3_600_000).toISOString();
            const now = new Date(Date.parse(HOUR) + round * 3_600_000 + 60_000).toISOString();
            await runHourlyArchive(root, { hour, now, clockStable: true, config, runId: `${hour}#t`, counts: {} });
            sizes.push((await readPending(root)).length);
        }
        assert.deepEqual(sizes, [12, 4, 0], '每轮消费 8 条，其余保留');
        const facts = await readFile(join(root, 'facts.md'), 'utf8');
        for (let i = 0; i < 20; i += 1)
            assert.ok(facts.includes(`第 ${i} 条待重放内容`), `主题${i} 最终必须进正文`);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('队列满时拒绝新入队、保留旧队列并写进 reconcile.log（D2）', async () => {
    const root = await workdir('dsh-fix2a-overflow-');
    try {
        const config = resolveConfig({ batch_total: 0, max_pending_rows: 10, new_per_hour: 0, new_per_day: 0 });
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'pending.md'), renderPending(Array.from({ length: 10 }, (_, i) => pendingRow(i))), 'utf8');
        const fresh = Array.from({ length: 3 }, (_, i) => ({
            key: `新来的${i}`, value: `队列已满时的新候选内容第 ${i} 条，足够长`, reason: '',
            tags: ['t1', 't2', 't3'], confidence: '中', pin: false, event_at: null,
        }));

        const outcome = await runHourlyArchive(root, {
            hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {}, candidates: fresh,
        });

        assert.equal(outcome.rejectedOverflow, 3, '队列满后被拒的新候选必须计数');
        const after = await readPending(root);
        assert.equal(after.length, 10, '旧队列一条不少');
        assert.deepEqual(after.map(row => row.candidate.key), Array.from({ length: 10 }, (_, i) => `主题${i}`), '保留旧数据，拒绝新来的');
        const log = await readFile(join(root, 'reconcile.log'), 'utf8');
        assert.match(log, /pending-full rejected=3/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('过期行仍按原 queuedAt 被丢弃并计数', async () => {
    const root = await workdir('dsh-fix2a-stale-');
    try {
        const config = resolveConfig({ pending_stale_days: 7, batch_total: 24, new_per_hour: 8, new_per_day: 48 });
        await mkdir(root, { recursive: true });
        const old = new Date(Date.parse(NOW) - 30 * 86_400_000).toISOString();
        await writeFile(join(root, 'pending.md'), renderPending([pendingRow(0, old), pendingRow(1, NOW)]), 'utf8');

        const outcome = await runHourlyArchive(root, {
            hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {},
        });

        assert.equal(outcome.droppedStale, 1, '过期行按原 queuedAt 判定');
        assert.equal(outcome.consumedPending, 1);
        assert.equal((await readPending(root)).length, 0);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
