/**
 * 阶段 5 回归：历史库自愈（1.3.7）。
 *
 * 1.3.6 及更早只改 INDEX 的「区」不搬正文，所以真实库里有 80 条冷区行
 * 指向不存在的 faded.md、正文全堆在 facts.md。新代码必须在第一轮归档时把它们归位。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { serializeBodyLine, serializeIndexTable, parseIndexTable, parseBodyDocument } from '../dist/storage/format.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';

const NOW = '2026-12-08T02:00:00.000Z';
const HOUR = '2026-12-08T02:00:00.000Z';
const DAY = 86_400_000;
const iso = ms => new Date(ms).toISOString();

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}

test('冷区行指向不存在的 faded.md 时，第一轮归档把正文搬过去', async () => {
    const root = await workdir('dsh-fix5-heal-');
    try {
        const config = resolveConfig();
        const base = Date.parse(NOW);
        const entries = [];
        const bodies = [];
        // 20 条热区 + 20 条冷区，全部的「文件」列都是 facts.md（1.3.6 的遗留状态）。
        for (let i = 0; i < 40; i += 1) {
            const cold = i >= 20;
            const created = iso(base - (cold ? 40 : 1) * DAY);
            entries.push({
                id: `m-legacy0000${String(i).padStart(2, '0')}`,
                file: 'facts.md',
                zone: cold ? 'faded' : 'hot',
                tags: ['a', 'b', 'c'],
                lastReinforcedAt: iso(base - 1 * DAY),
                rep: 0,
                confidence: '中',
                pin: false,
                fadeCandidateAt: null,
                fadedAt: cold ? iso(base - 30 * DAY) : null,
                createdAt: created,
                topic: `主题${i}`,
                summary: `摘要${i}`,
            });
            bodies.push({
                id: `m-legacy0000${String(i).padStart(2, '0')}`,
                key: `主题${i}`, value: `摘要${i}`, reason: '',
                tags: ['a', 'b', 'c'], eventAt: null, observedAt: created, updatedAt: created,
            });
        }
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
        await writeFile(join(root, 'facts.md'), `${bodies.map(serializeBodyLine).join('\n')}\n`, 'utf8');

        await runHourlyArchive(root, { hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {} });

        const rows = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'));
        const facts = parseBodyDocument(await readFile(join(root, 'facts.md'), 'utf8'));
        const faded = parseBodyDocument(await readFile(join(root, 'faded.md'), 'utf8'));
        assert.equal(rows.length, 40, '行数不变');
        assert.equal(facts.length, 20, '热区正文留在 facts.md');
        assert.equal(faded.length, 20, '冷区正文搬到 faded.md');
        // 「文件」列必须与正文实际位置一致
        for (const row of rows) {
            const expected = row.zone === 'faded' ? 'faded.md' : 'facts.md';
            assert.equal(row.file, expected, `${row.id} 的文件列应为 ${expected}`);
        }
        // 总行数不因搬家而增加
        assert.equal(facts.length + faded.length, 40);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('已经一致的库不会被重复搬动', async () => {
    const root = await workdir('dsh-fix5-noop-');
    try {
        const config = resolveConfig();
        const base = Date.parse(NOW);
        const created = iso(base - 1 * DAY);
        const entry = {
            id: 'm-ok0000000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: created, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: created, topic: '主题', summary: '摘要',
        };
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([entry]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine({
            id: 'm-ok0000000001', key: '主题', value: '摘要', reason: '',
            tags: ['a', 'b', 'c'], eventAt: null, observedAt: created, updatedAt: created,
        })}\n`, 'utf8');
        const factsBefore = await readFile(join(root, 'facts.md'), 'utf8');
        await runHourlyArchive(root, { hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {} });
        const factsAfter = await readFile(join(root, 'facts.md'), 'utf8');
        assert.equal(factsAfter, factsBefore, '一致的库不应被改写');
        const row = parseIndexTable(await readFile(join(root, 'INDEX.md'), 'utf8'))[0];
        assert.equal(row.file, 'facts.md');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
