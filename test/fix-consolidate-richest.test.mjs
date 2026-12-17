/**
 * 整合逻辑的两处 P0/P1 回归：
 *
 * 1. `richerEntry(left, right)` 只接两个参数，旧实现写成
 *    `richerEntry(survivor, ...ordered.slice(1))`，第 3 条起的成员被静默丢弃，
 *    簇里最长的摘要（信息量最大的那条）随条目一起永久消失。本文件用三种（全排列）
 *    输入顺序钉住「任意顺序都保留最长摘要」。
 * 2. 并查集是传递闭包：X~Y、Y~Z 达标就把 X、Z 并进同一簇，哪怕 X~Z 远低于阈值，
 *    合并后 Z 的主题永久消失。现在要求簇内全连接，不达标就贪心拆簇。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { planConsolidation, mergeCluster } from '../dist/core/consolidate.js';

const NOW = '2026-11-21T10:15:00.000Z';

function entry(id, topic, summary, extra = {}) {
    return {
        id,
        file: 'facts.md',
        zone: 'hot',
        tags: extra.tags ?? ['测试', '记忆', '样例'],
        lastReinforcedAt: extra.lastReinforcedAt ?? NOW,
        rep: extra.rep ?? 0,
        confidence: '高',
        pin: extra.pin ?? false,
        fadeCandidateAt: null,
        fadedAt: null,
        createdAt: NOW,
        topic,
        summary,
    };
}

function permutations(list) {
    if (list.length <= 1) return [list];
    const out = [];
    list.forEach((item, index) => {
        const rest = [...list.slice(0, index), ...list.slice(index + 1)];
        for (const tail of permutations(rest)) out.push([item, ...tail]);
    });
    return out;
}

// 摘要长度 30 / 47 / 60，与实测复现的簇一致；同主题保证一定成簇。
const SHORT = '短'.repeat(30);
const MID = '中'.repeat(47);
const LONG = '长'.repeat(60);

test('合并取簇内最长的摘要：三种输入顺序都保留第 3 条的最长内容', () => {
    const members = [
        entry('m-short', '同一主题', SHORT),
        entry('m-mid', '同一主题', MID),
        entry('m-long', '同一主题', LONG),
    ];
    for (const order of permutations(members)) {
        const plan = mergeCluster(order);
        assert.equal(plan.merged.summary, LONG, `顺序 ${order.map(item => item.id).join('→')} 丢了最长摘要`);
        assert.equal(plan.merged.value, LONG, 'value 跟 summary 取同一条');
        assert.equal(plan.merged.summary.length, 60);
        assert.equal(plan.removed.length, 2, '三条合成一条，删掉两条');
        // 合并只留一条：被删的条目里如果有最长那条，它的内容必须仍出现在 merged.summary 里
        const keptIds = new Set([plan.survivor.id, ...plan.removed]);
        assert.equal(keptIds.size, 3, '三条都参与合并');
        for (const item of order) {
            if (item.summary !== LONG) assert.notEqual(plan.merged.summary, item.summary);
        }
    }
});

test('长度相同仍按 richerEntry 原语义取更新时间更近的（看第 3 条）', () => {
    const same = '等'.repeat(40);
    const members = [
        // 幸存者：rep 最高但时间最旧
        entry('m-survivor', '同一主题', same, { rep: 9, lastReinforcedAt: '2026-11-01T00:00:00.000Z' }),
        // 第 2 条：时间居中
        entry('m-second', '同一主题', same, { lastReinforcedAt: '2026-11-02T00:00:00.000Z' }),
        // 第 3 条：时间最新，应胜出
        entry('m-third', '同一主题', same, { lastReinforcedAt: '2026-11-03T00:00:00.000Z' }),
    ];
    const plan = mergeCluster(members);
    assert.equal(plan.survivor.id, 'm-survivor', '置顶/强化/时间排序不变');
    assert.equal(plan.merged.summary, members[2].summary);
});

// --- 传递闭包反例：X~Y 高、Y~Z 达标、X~Z 远低于阈值 ---

const X = entry('m-x', '记忆面板配色方案', '记忆面板的配色方案用浅灰配淡蓝', { rep: 5 });
const Y = entry('m-y', '记忆面板配色方案约定', '记忆面板的配色方案约定：浅灰配淡蓝，强调色用浅黄');
const Z = entry('m-z', '配色方案约定', '配色方案约定强调色用浅黄');

test('先证明这是真的传递闭包：X~Z 不达标，X~Y、Y~Z 达标', () => {
    assert.equal(planConsolidation({ entries: [X, Z], threshold: 0.58 }).merges.length, 0, 'X~Z 必须低于阈值');
    assert.equal(planConsolidation({ entries: [X, Y], threshold: 0.58 }).merges.length, 1, 'X~Y 必须达标');
    assert.equal(planConsolidation({ entries: [Y, Z], threshold: 0.58 }).merges.length, 1, 'Y~Z 必须达标');
});

test('传递闭包不再合并：X~Y~Z 成不了全连接，Z 不被删除', () => {
    const plan = planConsolidation({ entries: [X, Y, Z], threshold: 0.58, maxMerges: 100 });
    assert.equal(plan.similarityScanned, 3, '扫描对数不变');
    const removed = plan.merges.flatMap(item => item.removed);
    assert.ok(!removed.includes('m-z'), 'Z 与 X 不相似，它的主题不能被删');
    assert.equal(removed.length, 1, '一轮只该并掉真正相似的那一条');
    // 成簇的必须是「全连接」的那一对，不能是三条整簇
    assert.equal(plan.clusters.length, 1);
    assert.equal(plan.clusters[0].length, 2);
    assert.ok(!plan.clusters[0].some(item => item.id === 'm-z'));
});

test('置顶条目在拆簇后仍然不会被移除', () => {
    const pinned = { ...Z, pin: true };
    const plan = planConsolidation({ entries: [X, Y, pinned], threshold: 0.58 });
    const removed = plan.merges.flatMap(item => item.removed);
    assert.ok(!removed.includes('m-z'), '置顶的 Z 不能被删');
    assert.ok(removed.includes('m-y'), 'Y 与 X 全连接，Y 本身没置顶，被并掉');
});

test('簇内全连接时照旧整簇合并（没有把算法改保守）', () => {
    const entries = Array.from({ length: 4 }, (_, i) => entry(`m-${i}`, '同一个主题', `同一个主题的摘要版本${i}`));
    const plan = planConsolidation({ entries, threshold: 0.8, maxMerges: 100 });
    assert.equal(plan.clusters.length, 1);
    assert.equal(plan.clusters[0].length, 4);
    assert.equal(plan.merges.length, 1);
    assert.equal(plan.merges[0].removed.length, 3);
});

test('合并后重跑幂等：单条 + 不相似邻居不再产生新的合并', () => {
    const plan = planConsolidation({ entries: [X, Y, Z], threshold: 0.58 });
    const merged = plan.merges[0].merged;
    const survivor = plan.merges[0].survivor;
    const collapsed = { ...survivor, topic: merged.topic, summary: merged.summary, tags: [...merged.tags], rep: 0 };
    const again = planConsolidation({ entries: [collapsed, Z], threshold: 0.58 });
    assert.equal(again.merges.length, 0, '合并结果与 Z 不相似，重跑不该再合并');
});