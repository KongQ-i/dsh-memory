/**
 * 按记忆类型分保留期（sticky / preference / normal / ephemeral）。
 *
 * 钉住三件事：
 * 1. 只靠条目已有字段（pin、tags）判定，不新增 INDEX 列，老库无需迁移；
 * 2. 判定顺序是 置顶 > 偏好 > 事件 > 普通（偏好误判成事件的代价更高）；
 * 3. 同样的年龄下，sticky > preference > normal > ephemeral 的 R 严格递减。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createDecayPolicy, classifyRetention, retentionMultiplier } from '../dist/core/decay.js';
import { resolveConfig } from '../dist/config.js';

const NOW = '2026-12-10T00:00:00.000Z';
const HOUR = 3_600_000;
/** 距今 hours 小时的 ISO 时间戳。 */
const aged = hours => new Date(Date.parse(NOW) - hours * HOUR).toISOString();

const entry = (tags, overrides = {}) => ({
    id: overrides.id ?? 'm-test000001',
    topic: '测试条目',
    summary: '摘要',
    tags,
    rep: overrides.rep ?? 0,
    pin: overrides.pin ?? false,
    lastReinforcedAt: overrides.lastReinforcedAt ?? NOW,
    createdAt: overrides.createdAt ?? NOW,
    zone: 'hot',
});

test('分类：置顶 / 偏好 / 事件 / 普通', () => {
    assert.equal(classifyRetention(entry(['配色'], { pin: true })), 'sticky');
    assert.equal(classifyRetention(entry(['用户习惯', '对话约定'])), 'preference');
    assert.equal(classifyRetention(entry(['版本', '发布'])), 'ephemeral');
    assert.equal(classifyRetention(entry(['记忆插件', '衰减'])), 'normal');
    assert.equal(classifyRetention(entry([])), 'normal');
});

test('保留期显式分类（2.6.0）：易失只认精确/显式标签，偏好按类别词首尾锚定，来源/元信息归 normal', () => {
    // 易失型不再对任意标签做子串命中：只带词根的派生标签归普通保留（更晚到期，不会更早删）。
    assert.equal(classifyRetention(entry(['安装包'])), 'normal');
    assert.equal(classifyRetention(entry(['测试环境部署说明'])), 'normal');
    assert.equal(classifyRetention(entry(['版本号'])), 'normal');
    // 偏好：类别词锚定在规范化标签首/尾的派生标签仍按偏好；紧邻否定的不算。
    assert.equal(classifyRetention(entry(['前端设计偏好'])), 'preference');
    assert.equal(classifyRetention(entry(['规则意识'])), 'preference');
    assert.equal(classifyRetention(entry(['流程约定'])), 'preference');
    assert.equal(classifyRetention(entry(['非偏好'])), 'normal');
    assert.equal(classifyRetention(entry(['不规则'])), 'normal');
    // 来源/元信息标签（记忆迁移 / 外部导入）不再因含「迁移」被误判成易失型。
    assert.equal(classifyRetention(entry(['记忆迁移'])), 'normal');
    assert.equal(classifyRetention(entry(['外部导入'])), 'normal');
    assert.equal(classifyRetention(entry(['关系迁移'])), 'normal');
    // 规范化后的精确标签仍按偏好/易失生效。
    assert.equal(classifyRetention(entry(['偏好'])), 'preference');
    assert.equal(classifyRetention(entry(['临时'])), 'ephemeral');
    assert.equal(classifyRetention(entry(['测试'])), 'ephemeral');
    // 显式类别标签（大小写/全半角/空白归一）。
    assert.equal(classifyRetention(entry(['retention:preference'])), 'preference');
    assert.equal(classifyRetention(entry(['类别：临时'])), 'ephemeral');
    assert.equal(classifyRetention(entry(['Retention = Normal'])), 'normal');
    // 同时命中偏好与易失时按更该留下处理。
    assert.equal(classifyRetention(entry(['临时', '约定'])), 'preference');
});

test('置顶优先于其他分类', () => {
    assert.equal(classifyRetention(entry(['版本', '发布'], { pin: true })), 'sticky');
});

test('倍率：4 / 2.5 / 1 / 0.5', () => {
    assert.equal(retentionMultiplier(entry(['x'], { pin: true })), 4);
    assert.equal(retentionMultiplier(entry(['用户习惯'])), 2.5);
    assert.equal(retentionMultiplier(entry(['记忆插件'])), 1);
    assert.equal(retentionMultiplier(entry(['发布'])), 0.5);
});

test('同样年龄下强度按类型递减，且与半衰期口径一致', () => {
    const decay = createDecayPolicy(resolveConfig({}));
    const at = aged(336); // 一个半衰期
    const strength = (tags, overrides) => decay.evaluate(entry(tags, { lastReinforcedAt: at, ...overrides }), NOW).strength;
    const sticky = strength(['x'], { pin: true });
    const preference = strength(['用户习惯']);
    const normal = strength(['记忆插件']);
    const ephemeral = strength(['发布']);
    assert.ok(sticky > preference && preference > normal && normal > ephemeral);
    // normal 恰好衰减到 0.5；ephemeral 是半个半衰期 → 0.25
    assert.ok(Math.abs(normal - 0.5) < 1e-9);
    assert.ok(Math.abs(ephemeral - 0.25) < 1e-9);
    assert.ok(Math.abs(preference - 2 ** -0.4) < 1e-9);
    assert.ok(Math.abs(sticky - 2 ** -0.25) < 1e-9);
});

test('复习增益与类型倍率相乘（rep 与类型互不覆盖）', () => {
    const decay = createDecayPolicy(resolveConfig({}));
    const at = aged(336);
    const plain = decay.evaluate(entry(['用户习惯'], { lastReinforcedAt: at }), NOW).strength;
    const repeated = decay.evaluate(entry(['用户习惯'], { lastReinforcedAt: at, rep: 3 }), NOW).strength;
    assert.ok(repeated > plain);
});