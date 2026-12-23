/**
 * 1.10.0 容量死锁与置顶丢失的回归测试。
 *
 * 钉住四件事：
 * 1. 库正好停在 memory_max_entries 上时必须仍有出口（冷区上限回收），不能永久冻结；
 * 2. 两路回收顺序执行，不会把同一批记忆多删一次（删到总容量以下）；
 * 3. 更新已有记忆不会把置顶抹掉；
 * 4. 热区拥堵只拦新增，不拦就地更新。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveConfig, DEFAULT_CONFIG } from '../dist/config.js';
import { planHour } from '../dist/core/plan-hour.js';
import { planCapacity, proposeCapacityTrash, proposeFadedTrim } from '../dist/core/capacity.js';
import { createDecayPolicy } from '../dist/core/decay.js';
import { planAdmit } from '../dist/storage/admit.js';

const NOW = '2026-11-21T10:15:00.000Z';

function entry(id, zone, ageHours, extra = {}) {
    const at = new Date(Date.parse(NOW) - ageHours * 3_600_000).toISOString();
    return {
        id,
        file: zone === 'faded' ? 'faded.md' : 'facts.md',
        zone,
        tags: ['测试'],
        lastReinforcedAt: at,
        rep: 0,
        confidence: '高',
        pin: false,
        fadeCandidateAt: null,
        fadedAt: zone === 'faded' ? at : null,
        createdAt: at,
        topic: `主题-${id}`,
        summary: `摘要-${id}`,
        ...extra,
    };
}

test('faded_max_lines 默认 500，且被总容量收敛、非法值被拒', () => {
    assert.equal(DEFAULT_CONFIG.faded_max_lines, 500);
    const capped = resolveConfig({ memory_max_entries: 100, faded_max_lines: 500 });
    assert.equal(capped.faded_max_lines, 100, '冷区上限不得超过总容量');
    assert.throws(() => resolveConfig({ faded_max_lines: 0 }), RangeError);
});

test('冷区超上限时回收最弱的，置顶与保护期内不动', () => {
    const config = resolveConfig({ memory_max_entries: 100, faded_max_lines: 3, protect_hours: 24 });
    const decay = createDecayPolicy(config);
    const entries = [
        entry('pinned', 'faded', 900, { pin: true }),
        entry('fresh', 'faded', 1),          // 保护期内
        entry('old1', 'faded', 800),
        entry('old2', 'faded', 700),
        entry('old3', 'faded', 600),
        entry('old4', 'faded', 500),
    ];
    const trim = proposeFadedTrim({ entries, now: NOW, decay, config });
    // 6 条冷区，上限 3，超 3 条；但 pinned 与 fresh 不可删，只能删 3 条最弱的
    assert.deepEqual(trim.map(t => t.id).sort(), ['old1', 'old2', 'old3'], '最弱的先走：越老越弱');
    assert.ok(trim.every(t => t.kind === 'trash' && t.after === null));
});

test('库正好停在总容量上时仍有出口，不会永久冻结', () => {
    const config = resolveConfig({ memory_max_entries: 5, faded_max_lines: 3, protect_hours: 0 });
    // 5 条 == 上限，其中 4 条在冷区（超冷区上限 1 条）
    const entries = [
        entry('h1', 'hot', 10),
        entry('f1', 'faded', 900),
        entry('f2', 'faded', 800),
        entry('f3', 'faded', 700),
        entry('f4', 'faded', 600),
    ];
    const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
    // 冷区上限回收 1 条 -> 剩 4 条 < 总量上限，新记忆有位置
    assert.equal(plan.entries.length, 4);
    assert.deepEqual(plan.transitions.map(t => t.id), ['f1'], '先回收最弱的冷条目');
    assert.equal(plan.admissionPaused, false, '腾出位置后不再暂停准入');
    // 反证：没有这条出口时，proposeCapacityTrash 在正好等于上限时一条都不删
    const decay = createDecayPolicy(config);
    assert.deepEqual(proposeCapacityTrash({ entries, now: NOW, decay, config }), []);
});

test('总量回收与冷区回收顺序执行，不会多删（超量 2 条 + 满库缓冲 1 条）', () => {
    const config = resolveConfig({ memory_max_entries: 5, faded_max_lines: 4, protect_hours: 0 });
    // 7 条：超总量 2，且冷区 6 条超冷区上限 2。两路若各按删除前集合算会删 4 条。
    // 2.6.0：总量回收删 2 后恰好停在满库（5 条），再从冷区回收最多 1 条腾出满库缓冲，
    // 使 admissionPaused=false；全轮仍远低于单轮预算 20，不会多删。
    const entries = [
        entry('h1', 'hot', 10),
        entry('f1', 'faded', 900),
        entry('f2', 'faded', 800),
        entry('f3', 'faded', 700),
        entry('f4', 'faded', 600),
        entry('f5', 'faded', 500),
        entry('f6', 'faded', 400),
    ];
    const plan = planCapacity({ entries, now: NOW, clockStable: true, config });
    assert.equal(plan.transitions.length, 3, '超出 2 条 + 满库缓冲 1 条');
    assert.equal(plan.entries.length, 4);
    assert.deepEqual(plan.transitions.map(t => t.id).sort(), ['f1', 'f2', 'f3']);
    assert.equal(plan.admissionPaused, false, '腾出缓冲后不再暂停准入');
});

test('更新已有记忆不会抹掉置顶', () => {
    const config = resolveConfig({ memory_max_entries: 1800 });
    const pinned = entry('m-pin', 'hot', 10, { pin: true, topic: '回复格式', summary: '先结论后细节' });
    const out = planAdmit({
        entries: [pinned],
        bodies: [{ id: 'm-pin', key: '回复格式', value: '先结论后细节', reason: null, tags: ['回复', '格式', '约定'], eventAt: null }],
        bodyTexts: { 'facts.md': '', 'faded.md': '' },
        indexText: null, pending: [], pendingText: null, reconcileText: null,
    }, {
        now: NOW,
        candidates: [{
            key: '回复格式', value: '先结论后细节，并多用表格', reason: '用户补充',
            tags: ['回复', '格式', '约定'], confidence: '中', pin: false, event_at: null,
        }],
        usage: { hour: 0, day: 0 },
        paused: false,
        config,
    });
    assert.equal(out.counts.updated, 1);
    assert.equal(out.entries[0].pin, true, '普通更新不得解除置顶');
    assert.equal(out.entries[0].summary, '先结论后细节，并多用表格');
});

test('热区拥堵只拦新增，就地更新照常写入', () => {
    const config = resolveConfig({ memory_max_entries: 1800, index_max_rows: 1 });
    const out = planAdmit({
        entries: [entry('m-1', 'hot', 10, { topic: '发布方式', summary: '旧值' })],
        bodies: [{ id: 'm-1', key: '发布方式', value: '旧值', reason: null, tags: ['发布', '流程', '约定'], eventAt: null }],
        bodyTexts: { 'facts.md': '', 'faded.md': '' },
        indexText: null, pending: [], pendingText: null, reconcileText: null,
    }, {
        now: NOW,
        candidates: [
            { key: '发布方式', value: '新值', reason: '更新', tags: ['发布', '流程', '约定'], confidence: '中', pin: false, event_at: null },
            { key: '全新主题', value: '全新内容', reason: '新增', tags: ['新', '主题', '标签'], confidence: '中', pin: false, event_at: null },
        ],
        usage: { hour: 0, day: 0 },
        paused: true,
        config,
    });
    assert.equal(out.counts.updated, 1, '暂停期间更新仍应落盘');
    assert.equal(out.counts.created, 0, '暂停期间不得新增');
    assert.equal(out.entries.length, 1);
    assert.equal(out.deferred.length, 1, '新增进 pending 等待重放');
});


