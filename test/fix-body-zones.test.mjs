/**
 * 阶段 2c-1 回归：状态流转必须落到正文（1.3.7）。
 *
 * 修之前：移冷只改 INDEX 的「区」与 faded_at，正文行永远留在 facts.md，
 *         「文件」列也永远是 facts.md（冷区指向不存在的 faded.md）；
 *         trash 只删 INDEX 行，正文行留在盘上继续占 facts_max_lines 名额，
 *         报告却写「删除 N」。真实库里 60 条冷区行全部指向不存在的 faded.md。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { serializeBodyLine, serializeIndexTable, parseIndexTable, parseBodyDocument } from '../dist/storage/format.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';

const NOW = '2026-12-07T10:00:00.000Z';
const HOUR = '2026-12-07T10:00:00.000Z';
const DAY = 86_400_000;
const iso = ms => new Date(ms).toISOString();

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function entry(id, topic, summary, ms, extra = {}) {
    const at = iso(ms);
    return {
        id, file: 'facts.md', zone: 'hot', tags: ['t1', 't2', 't3'],
        lastReinforcedAt: at, rep: 0, confidence: '中', pin: false,
        fadeCandidateAt: null, fadedAt: null, createdAt: at, topic, summary, ...extra,
    };
}
function body(id, topic, value, ms) {
    const at = iso(ms);
    return { id, key: topic, value, reason: '', tags: ['t1', 't2', 't3'], eventAt: null, observedAt: at, updatedAt: at };
}

test('移冷时正文行搬到 faded.md，INDEX 文件列同步', async () => {
    const root = await workdir('dsh-fix2c-fade-');
    try {
        const config = resolveConfig();
        const base = Date.parse(NOW);
        const old = base - 60 * DAY;
        // 已过 protect_hours、衰减到头、且已是候选：下一轮必须移冷。
        const e = entry('m-fade0000001', '该移冷的', '这条记忆应该被移进冷区', old, {
            fadeCandidateAt: iso(base - 2 * DAY),
            lastReinforcedAt: iso(base - 60 * DAY),
        });
        // 另一条新鲜记忆留在热区，避免全部搬空。
        const keep = entry('m-keep0000001', '留在热区', '这条记忆还新鲜', base - 1 * DAY);
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([e, keep]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${[body('m-fade0000001', '该移冷的', '这条记忆应该被移进冷区', old), body('m-keep0000001', '留在热区', '这条记忆还新鲜', base - 1 * DAY)].map(serializeBodyLine).join('\n')}\n`, 'utf8');

        const outcome = await runHourlyArchive(root, {
            hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {},
        });
        assert.equal(outcome.archive.transitionCounts.fadedOut, 1, '必须真的移冷');

        const facts = await readFile(join(root, 'facts.md'), 'utf8');
        const faded = await readFile(join(root, 'faded.md'), 'utf8');
        assert.ok(!facts.includes('m-fade0000001'), 'facts.md 里不能留着冷区条目');
        assert.ok(faded.includes('m-fade0000001'), '冷区正文必须落到 faded.md');
        assert.ok(facts.includes('m-keep0000001'), '热区条目不动');

        const rows = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'));
        const cold = rows.find(row => row.id === 'm-fade0000001');
        assert.equal(cold.zone, 'faded');
        assert.equal(cold.file, 'faded.md', '文件列必须指向正文实际所在文件');
        assert.equal(rows.find(row => row.id === 'm-keep0000001').file, 'facts.md');

        // 正文行数不因移冷而增加
        assert.equal(parseBodyDocument(facts).length + parseBodyDocument(faded).length, 2);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('trash 时正文行真的从盘上删除', async () => {
    const root = await workdir('dsh-fix2c-trash-');
    try {
        const config = resolveConfig();
        const base = Date.parse(NOW);
        const ancient = base - 200 * DAY;
        const entries = [];
        const bodies = [];
        for (let i = 0; i < 9; i += 1) {
            entries.push(entry(`m-keep000000${i}`, `保留${i}`, `保留的摘要${i}`, base - 40 * DAY, {
                zone: 'faded', fadedAt: iso(base - 30 * DAY), lastReinforcedAt: iso(base - 1 * DAY),
            }));
            bodies.push(body(`m-keep000000${i}`, `保留${i}`, `保留的摘要${i}`, base - 40 * DAY));
        }
        entries.push(entry('m-trash0000001', '该删的', '这条应该被删除', ancient, {
            zone: 'faded', fadedAt: iso(ancient), lastReinforcedAt: iso(ancient),
        }));
        bodies.push(body('m-trash0000001', '该删的', '这条应该被删除', ancient));
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
        await writeFile(join(root, 'faded.md'), `${bodies.map(serializeBodyLine).join('\n')}\n`, 'utf8');

        const outcome = await runHourlyArchive(root, {
            hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {},
        });
        assert.equal(outcome.archive.transitionCounts.trashed, 1);

        const index = await readFile(join(root, 'INDEX.md'), 'utf8');
        const faded = await readFile(join(root, 'faded.md'), 'utf8');
        assert.ok(!index.includes('m-trash0000001'), 'INDEX 行必须删除');
        assert.ok(!faded.includes('m-trash0000001'), '正文行必须一起删除，不能留在盘上');
        assert.equal(parseBodyDocument(faded).length, 9, '其余 9 条保留');
        assert.match(outcome.archive.reportLine, /移入回收站 1/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('冷区条目复活时正文行搬回 facts.md', async () => {
    const root = await workdir('dsh-fix2c-revive-');
    try {
        const config = resolveConfig();
        const base = Date.parse(NOW);
        const old = base - 40 * DAY;
        const e = entry('m-revive000001', '被命中的冷区', '这条冷区记忆被强命中', old, {
            zone: 'faded', file: 'faded.md', fadedAt: iso(base - 30 * DAY), lastReinforcedAt: iso(base - 30 * DAY),
        });
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([e]), 'utf8');
        await writeFile(join(root, 'faded.md'), `${serializeBodyLine(body('m-revive000001', '被命中的冷区', '这条冷区记忆被强命中', old))}\n`, 'utf8');
        await mkdir(join(root, 'hits', 's1'), { recursive: true });
        // 命中必须落在被归档的那一小时（10:00–10:59）内，否则 aggregateHits 会把它滤掉。
        // 命中时刻（10:30）晚于 now（10:00），因此这条时间戳「在未来」——
        // 衰减策略必须钳住它，而不是让整轮归档抛 RangeError。
        await writeFile(join(root, 'hits', 's1', '2026-12-07-10.log'),
            'm-revive000001,2026-12-07T10:30:00.000Z,match=exact,score=3,clue=strong,stage=confirmed\n', 'utf8');

        const outcome = await runHourlyArchive(root, {
            hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {},
        });
        assert.equal(outcome.archive.transitionCounts.revived, 1);

        const facts = await readFile(join(root, 'facts.md'), 'utf8');
        const faded = await readFile(join(root, 'faded.md'), 'utf8');
        assert.ok(facts.includes('m-revive000001'), '复活后正文必须回到 facts.md');
        assert.ok(!faded.includes('m-revive000001'), 'faded.md 里不能留副本');
        const row = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'))[0];
        assert.equal(row.zone, 'hot');
        assert.equal(row.file, 'facts.md');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
