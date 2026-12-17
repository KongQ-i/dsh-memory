/**
 * 注入前的多样性重排（MMR）。
 *
 * 场景：三条几乎同义的「配色」记忆 score 最高，一条「发布流程」记忆分数略低。
 * 纯相关度排序会把三条配色都塞进注入位；重排后第四条应该在第三条配色之前出现。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { diversifyRecall } from '../dist/core/retrieval.js';

const recall = (id, topic, summary, tags, score) => ({
    id, topic, summary, tags, strength: 0.9, match: 'exact', score,
});

const pool = [
    recall('m-a', '前端配色方案', '主色 #F0F1F6，强调色 #FDF4A5', ['配色', '前端设计偏好'], 10),
    recall('m-b', '配色方案', '主色 #F0F1F6，强调色 #FDF4A5，简约大气', ['配色', '前端设计偏好'], 9),
    recall('m-c', '配色偏好', '主色 #F0F1F6，强调色 #FDF4A5', ['配色'], 8.9),
    recall('m-d', '发布流程', '发布需四源版本同步并更新 CHANGELOG', ['版本', '发布'], 8),
];

test('λ=0 时等价于纯相关度排序', () => {
    const ordered = diversifyRecall(pool, { lambda: 0 });
    assert.deepEqual(ordered.map(item => item.id), ['m-a', 'm-b', 'm-c', 'm-d']);
});

test('默认 λ 把异质条目提到第三条同义词前面', () => {
    const ordered = diversifyRecall(pool).map(item => item.id);
    assert.deepEqual(ordered, ['m-a', 'm-d', 'm-c', 'm-b']);
    // 关键性质：异质条目挤进前两位，而不是被三条同义记忆压在最后
    assert.ok(ordered.indexOf('m-d') < 2);
});

test('返回全部条目，不丢不重', () => {
    const ordered = diversifyRecall(pool);
    assert.equal(ordered.length, pool.length);
    assert.equal(new Set(ordered.map(item => item.id)).size, pool.length);
});

test('空输入与单条输入原样返回', () => {
    assert.deepEqual(diversifyRecall([]), []);
    const single = [pool[0]];
    assert.deepEqual(diversifyRecall(single).map(item => item.id), ['m-a']);
});

test('同分时保持输入顺序（确定性）', () => {
    const tied = [
        recall('m-x', '甲', '甲的内容', ['甲'], 5),
        recall('m-y', '乙', '乙的内容', ['乙'], 5),
    ];
    assert.deepEqual(diversifyRecall(tied, { lambda: 0 }).map(item => item.id), ['m-x', 'm-y']);
});