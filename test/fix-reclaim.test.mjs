/**
 * 「回收空间」存储层能力的回归测试。
 *
 * 钉住六件事：
 * 1. 空库 / 没 INDEX / 坏 INDEX 都不崩，removed 为 0；
 * 2. 库还没满时一条不删，且 INDEX 字节不变（skipped: 'enough-space'）；
 * 3. 全置顶 / 全在保护期内时删不动，但不报错；
 * 4. 删的顺序是「先冷区、同区最弱先走」，且不超过单次上限；
 * 5. 目标要的比候选多时，删到候选用完就停，不无限循环；
 * 6. 删完 INDEX 无残留行、正文对应行消失、未删的行一字不改、reconcile.log 有留痕。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { reclaimSpace } from '../dist/storage/reclaim.js';

const NOW = '2026-12-10T10:00:00.000Z';
const HOUR = 3_600_000;

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function at(ageHours) {
    return new Date(Date.parse(NOW) - ageHours * HOUR).toISOString();
}
/**
 * 主题一律用单字：「甲」「乙」之间没有二元组，相似度为 0，
 * 于是前置的同类整合不会真的合并，测试断言的就是纯回收行为。
 */
const TOPICS = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑'];
const SUMMARIES = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '夏'];

function entry(id, zone, ageHours, index, extra = {}) {
    const iso = at(ageHours);
    return {
        id,
        file: zone === 'faded' ? 'faded.md' : 'facts.md',
        zone,
        tags: ['测试', '回收', '容量'],
        lastReinforcedAt: iso,
        rep: 0,
        confidence: '中',
        pin: false,
        fadeCandidateAt: null,
        fadedAt: zone === 'faded' ? iso : null,
        createdAt: iso,
        topic: TOPICS[index % TOPICS.length],
        summary: SUMMARIES[index % SUMMARIES.length],
        ...extra,
    };
}
function bodyOf(item) {
    return {
        id: item.id,
        key: item.topic,
        value: `内容-${item.summary}`,
        reason: '测试来源',
        tags: ['测试', '回收', '容量'],
        eventAt: null,
        observedAt: NOW,
        updatedAt: NOW,
    };
}
/** 按条目所属区写正文：facts.md 放热区行，faded.md 放冷区行。 */
async function writeLibrary(root, entries) {
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
    const hot = entries.filter(item => item.zone === 'hot');
    const faded = entries.filter(item => item.zone === 'faded');
    await writeFile(join(root, 'facts.md'), hot.map(item => `${serializeBodyLine(bodyOf(item))}\n`).join(''), 'utf8');
    await writeFile(join(root, 'faded.md'), faded.map(item => `${serializeBodyLine(bodyOf(item))}\n`).join(''), 'utf8');
}
async function readIfExists(root, name) {
    try {
        return await readFile(join(root, name), 'utf8');
    }
    catch {
        return null;
    }
}

test('没有 INDEX 时不崩，一条不删也不留痕', async () => {
    const root = await workdir('dsh-reclaim-empty-');
    try {
        assert.deepEqual(await readdir(root), []);
        const result = await reclaimSpace(root, { config: resolveConfig({ memory_max_entries: 10 }), now: NOW });
        assert.deepEqual(result, { merged: 0, removed: 0, trashed: 0, rows: 0, capacity: 10 });
        assert.equal(result.skipped, undefined, '没有 INDEX 不是「空间够」也不是「坏索引」');
        assert.deepEqual(await readdir(root), [], '空库不该被凭空写出文件');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('INDEX 为空或坏掉时返回 bad-index，removed 为 0', async () => {
    const root = await workdir('dsh-reclaim-badindex-');
    try {
        const config = resolveConfig({ memory_max_entries: 10 });
        await writeFile(join(root, 'INDEX.md'), '', 'utf8');
        const empty = await reclaimSpace(root, { config, now: NOW });
        assert.equal(empty.removed, 0);
        assert.equal(empty.rows, 0);
        assert.equal(empty.skipped, 'bad-index', '空 INDEX 解析不出表头');

        await writeFile(join(root, 'INDEX.md'), '这不是一张表\n| 列 | 值 |\n', 'utf8');
        const broken = await reclaimSpace(root, { config, now: NOW });
        assert.equal(broken.removed, 0);
        assert.equal(broken.skipped, 'bad-index');
        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), '这不是一张表\n| 列 | 值 |\n', '坏 INDEX 必须原样保留');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('库还没满时 skipped 为 enough-space，索引与正文一字不改', async () => {
    const root = await workdir('dsh-reclaim-enough-');
    try {
        const config = resolveConfig({ memory_max_entries: 10, protect_hours: 0 });
        // 5 条 <= 10 * 0.9 = 9：已经是够空的。
        const entries = [
            entry('m-hot00000001', 'hot', 900, 0),
            entry('m-hot00000002', 'hot', 800, 1),
            entry('m-hot00000003', 'hot', 700, 2),
            entry('m-fade0000001', 'faded', 600, 3),
            entry('m-fade0000002', 'faded', 500, 4),
        ];
        await writeLibrary(root, entries);
        const indexBefore = await readFile(join(root, 'INDEX.md'), 'utf8');
        const factsBefore = await readFile(join(root, 'facts.md'), 'utf8');
        const fadedBefore = await readFile(join(root, 'faded.md'), 'utf8');

        const result = await reclaimSpace(root, { config, now: NOW });
        assert.equal(result.removed, 0);
        assert.equal(result.rows, 5);
        assert.equal(result.capacity, 10);
        assert.equal(result.merged, 0);
        assert.equal(result.skipped, 'enough-space');
        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), indexBefore);
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), factsBefore);
        assert.equal(await readFile(join(root, 'faded.md'), 'utf8'), fadedBefore);
        assert.equal(await readIfExists(root, 'reconcile.log'), null, '没删就不该留痕');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('全是置顶时删不动，但不报错', async () => {
    const root = await workdir('dsh-reclaim-pinned-');
    try {
        // 容量 4，目标行数 floor(4 * 0.9) = 3；4 条全是置顶，需要删 1 条却无从下手。
        const config = resolveConfig({ memory_max_entries: 4, protect_hours: 0 });
        const entries = [
            entry('m-pin00000001', 'hot', 900, 0, { pin: true }),
            entry('m-pin00000002', 'hot', 800, 1, { pin: true }),
            entry('m-pin00000003', 'faded', 700, 2, { pin: true }),
            entry('m-pin00000004', 'faded', 600, 3, { pin: true }),
        ];
        await writeLibrary(root, entries);
        const indexBefore = await readFile(join(root, 'INDEX.md'), 'utf8');

        const result = await reclaimSpace(root, { config, now: NOW });
        assert.equal(result.removed, 0);
        assert.equal(result.rows, 4, '置顶条目一条都不能少');
        assert.equal(result.capacity, 4);
        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), indexBefore);
        assert.equal(await readIfExists(root, 'reconcile.log'), null);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('全在保护期内时同样删不动', async () => {
    const root = await workdir('dsh-reclaim-protected-');
    try {
        // protect_hours 24：全部条目都是 1 小时前建的，都在保护期内。
        const config = resolveConfig({ memory_max_entries: 4, protect_hours: 24 });
        const entries = [
            entry('m-young000001', 'faded', 4, 0),
            entry('m-young000002', 'faded', 3, 1),
            entry('m-young000003', 'hot', 2, 2),
            entry('m-young000004', 'hot', 1, 3),
        ];
        await writeLibrary(root, entries);
        const indexBefore = await readFile(join(root, 'INDEX.md'), 'utf8');
        const fadedBefore = await readFile(join(root, 'faded.md'), 'utf8');

        const result = await reclaimSpace(root, { config, now: NOW });
        assert.equal(result.removed, 0);
        assert.equal(result.rows, 4);
        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), indexBefore);
        assert.equal(await readFile(join(root, 'faded.md'), 'utf8'), fadedBefore);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('先删冷区、同区最弱先走；正文行同步消失，未删的行一字不改', async () => {
    const root = await workdir('dsh-reclaim-order-');
    try {
        // 容量 5 -> 目标行数 4；6 条要删 2 条。
        const config = resolveConfig({ memory_max_entries: 5, protect_hours: 0 });
        const entries = [
            entry('m-fade0000001', 'faded', 900, 0), // 最弱的冷条目
            entry('m-fade0000002', 'faded', 800, 1), // 次弱
            entry('m-fade0000003', 'faded', 100, 2), // 冷区里最强的，留下
            entry('m-hot00000001', 'hot', 700, 3),
            entry('m-hot00000002', 'hot', 600, 4),
            entry('m-hot00000003', 'hot', 500, 5),
        ];
        await writeLibrary(root, entries);
        const factsBefore = await readFile(join(root, 'facts.md'), 'utf8');
        assert.ok(factsBefore.includes('m-hot00000001'));

        const result = await reclaimSpace(root, { config, now: NOW });
        // 2.6.0：单次腾空最多 ceil(容量×5%) 条（至少 1 条）；容量 5 → 单轮只移出 1 条（进回收站）。
        assert.equal(result.merged, 0, '主题互不相似，不该合并');
        assert.equal(result.removed, 1);
        assert.equal(result.trashed, 1);
        assert.equal(result.rows, 5);
        assert.equal(result.capacity, 5);

        const indexAfter = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(!indexAfter.includes('m-fade0000001'), '最弱的冷条目必须先走');
        for (const kept of ['m-fade0000002', 'm-fade0000003', 'm-hot00000001', 'm-hot00000002', 'm-hot00000003'])
            assert.ok(indexAfter.includes(kept), `${kept} 不该被删`);
        assert.equal(indexAfter, serializeIndexTable([
            entries[1], entries[2], entries[3], entries[4], entries[5],
        ]), 'INDEX 必须等于「删掉一条后重新序列化」的结果，没有残留行');

        // 热区正文完全没被碰：未删的行一字不改。
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), factsBefore);
        // 冷区正文只剩留下来的两条。
        assert.equal(await readFile(join(root, 'faded.md'), 'utf8'),
            `${serializeBodyLine(bodyOf(entries[1]))}\n${serializeBodyLine(bodyOf(entries[2]))}\n`);

        // 2.6.0：移除先进回收站，不再硬删；reconcile.log 写 trash-in 逐条审计（不含正文）。
        const log = await readFile(join(root, 'reconcile.log'), 'utf8');
        const lines = log.split('\n').filter(line => line !== '');
        assert.equal(lines.length, 1);
        assert.match(lines[0], new RegExp(`^${NOW} trash-in id=m-fade0000001 topic=甲 reason=reclaim from=faded strength=\\d\\.\\d{3}$`));
        const { listTrash } = await import('../dist/storage/trash.js');
        const trash = await listTrash(root, { config });
        assert.equal(trash.total, 1);
        assert.equal(trash.entries[0].id, 'm-fade0000001');
        assert.equal(trash.entries[0].reason, 'reclaim');
        assert.equal(trash.entries[0].fromZone, 'faded');
        // 原强度写进回收站条目（越老越弱：先删的那条强度必须更小）。
        const stored = JSON.parse(await readFile(join(root, 'trash', 'trash.json'), 'utf8'));
        assert.ok(stored.entries[0].strength > 0 && stored.entries[0].strength < 1);
        assert.ok(stored.entries[0].body.value.startsWith('内容-'), '回收项保存完整正文供恢复');
        assert.ok(!log.includes('内容-'), '审计不含正文');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('冷区删空了还不够时，继续用热区候选补足', async () => {
    const root = await workdir('dsh-reclaim-hottop-');
    try {
        // 容量 5 -> 目标 4；6 条删 2 条：1 条冷区 + 1 条热区。
        const config = resolveConfig({ memory_max_entries: 5, protect_hours: 0 });
        const entries = [
            entry('m-fade0000001', 'faded', 900, 0),
            entry('m-hot00000001', 'hot', 800, 1),
            entry('m-hot00000002', 'hot', 700, 2),
            entry('m-hot00000003', 'hot', 600, 3),
            entry('m-hot00000004', 'hot', 500, 4),
            entry('m-hot00000005', 'hot', 400, 5),
        ];
        await writeLibrary(root, entries);

        const result = await reclaimSpace(root, { config, now: NOW, maxRemovals: 2 });
        assert.equal(result.removed, 2);
        assert.equal(result.rows, 4);
        const indexAfter = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(!indexAfter.includes('m-fade0000001'), '冷区先走');
        assert.ok(!indexAfter.includes('m-hot00000001'), '冷区删完还不够，补最弱的热区条目');
        // 冷区被删空 -> faded.md 写成空字符串。
        assert.equal(await readFile(join(root, 'faded.md'), 'utf8'), '');
        assert.ok(indexAfter.includes('m-hot00000005'));
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('目标要的比候选多时，删到候选用完为止，不无限循环', async () => {
    const root = await workdir('dsh-reclaim-exhaust-');
    try {
        // 容量 10 -> 目标 9；12 条要删 3 条，但只有 2 条可删（其余置顶）。
        const config = resolveConfig({ memory_max_entries: 10, protect_hours: 0 });
        const entries = [
            entry('m-free00000001', 'faded', 900, 0),
            entry('m-free00000002', 'faded', 800, 1),
            entry('m-pin00000001', 'hot', 700, 2, { pin: true }),
            entry('m-pin00000002', 'hot', 600, 3, { pin: true }),
            entry('m-pin00000003', 'hot', 500, 4, { pin: true }),
            entry('m-pin00000004', 'hot', 400, 5, { pin: true }),
            entry('m-pin00000005', 'hot', 300, 6, { pin: true }),
            entry('m-pin00000006', 'faded', 200, 7, { pin: true }),
            entry('m-pin00000007', 'faded', 150, 8, { pin: true }),
            entry('m-pin00000008', 'faded', 120, 9, { pin: true }),
            entry('m-pin00000009', 'hot', 100, 10, { pin: true }),
            entry('m-pin00000010', 'hot', 50, 11, { pin: true }),
        ];
        await writeLibrary(root, entries);

        // 显式放开单次上限，验证候选不够时删到候选用完、不扩到置顶。
        const result = await reclaimSpace(root, { config, now: NOW, maxRemovals: 10 });
        assert.equal(result.removed, 2, '只删可删的两条');
        assert.equal(result.rows, 10, '仍高于目标 9，但不能再删置顶');
        const indexAfter = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(!indexAfter.includes('m-free00000001'));
        assert.ok(!indexAfter.includes('m-free00000002'));
        assert.ok(indexAfter.includes('m-pin00000010'));
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('maxRemovals 限制单次删除量', async () => {
    const root = await workdir('dsh-reclaim-cap-');
    try {
        const config = resolveConfig({ memory_max_entries: 5, protect_hours: 0 });
        const entries = [
            entry('m-fade0000001', 'faded', 900, 0),
            entry('m-fade0000002', 'faded', 800, 1),
            entry('m-fade0000003', 'faded', 700, 2),
            entry('m-hot00000001', 'hot', 600, 3),
            entry('m-hot00000002', 'hot', 500, 4),
            entry('m-hot00000003', 'hot', 400, 5),
        ];
        await writeLibrary(root, entries);

        const result = await reclaimSpace(root, { config, now: NOW, maxRemovals: 1 });
        assert.equal(result.removed, 1, '单次上限压住了删除量');
        assert.equal(result.rows, 5);
        const indexAfter = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(!indexAfter.includes('m-fade0000001'));
        assert.ok(indexAfter.includes('m-fade0000003'), '只删最弱的一条');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('targetFreeRatio 决定要删多少条', async () => {
    const root = await workdir('dsh-reclaim-ratio-');
    try {
        const config = resolveConfig({ memory_max_entries: 10, protect_hours: 0 });
        const entries = [];
        for (let i = 0; i < 10; i += 1) entries.push(entry(`m-hot0000000${i}`, 'hot', 1000 - i * 10, i));
        await writeLibrary(root, entries);

        // 默认 10%：10 条正好等于上限，需要删 1 条才能留出 1 个空位。
        const byDefault = await reclaimSpace(root, { config, now: NOW, maxRemovals: 10 });
        assert.equal(byDefault.rows, 9);
        assert.equal(byDefault.removed, 1);

        // 目标 30%：删到 <= 7 条，差 2 条。
        const wider = await reclaimSpace(root, { config, now: NOW, targetFreeRatio: 0.3, maxRemovals: 10 });
        assert.equal(wider.rows, 7);
        assert.equal(wider.removed, 2);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('回收后 INDEX 仍有可用表头，可以再跑一次', async () => {
    const root = await workdir('dsh-reclaim-again-');
    try {
        // 容量 2 -> 目标 1；2 条删 1 条后剩 1 条，再跑一次应该 enough-space。
        const config = resolveConfig({ memory_max_entries: 2, protect_hours: 0 });
        const entries = [
            entry('m-fade0000001', 'faded', 900, 0),
            entry('m-hot00000001', 'hot', 800, 1),
        ];
        await writeLibrary(root, entries);
        const first = await reclaimSpace(root, { config, now: NOW });
        assert.equal(first.removed, 1);
        assert.equal(first.rows, 1);
        const second = await reclaimSpace(root, { config, now: NOW });
        assert.equal(second.removed, 0);
        assert.equal(second.rows, 1);
        assert.equal(second.skipped, 'enough-space');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});