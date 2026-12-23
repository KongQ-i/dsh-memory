/**
 * 2.6.0 清除/保留修复回归（一）：熔断限额内分批、容量/冷区共享预算与满库恢复、
 * 保留期显式分类、只有 confirmed/used 计入强化。
 *
 * 覆盖 PLAN.md 三.1 / 三.2 / 三.3 / 三.4 与 四.4 的核心纯函数语义：
 *   - 移冷/降级熔断按额度部分执行；自然删除熔断按额度部分执行；warning 带拟/实/顺延数量；
 *   - 容量回收与冷区回收共享单轮预算，合计不翻倍；
 *   - 恰好满库时自动回收合格冷区腾出约 5% 缓冲（至少 1 条），置顶/保护期不动，全置顶仍暂停；
 *   - 保留期只认规范化精确标签/显式类别，记忆迁移/外部导入归 normal；
 *   - injected 不再自动强化，confirmed / used 共用每小时上限。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveConfig } from '../dist/config.js';
import { planHour } from '../dist/core/plan-hour.js';
import { planCapacity, proposeCapacityTrash, proposeFadedTrim, maxTrashPerRound } from '../dist/core/capacity.js';
import { createDecayPolicy, classifyRetention, retentionMultiplier } from '../dist/core/decay.js';
import { aggregateHits, REINFORCING_STAGES } from '../dist/core/reinforcement.js';
import { planHourlyArchive } from '../dist/core/archive.js';
import { guardTransitions, fuseLimits, createTransitionGuard } from '../dist/core/transition-guard.js';

const HOUR = 3_600_000;
const NOW = '2026-12-21T15:00:01.000Z';
const NOW_MS = Date.parse(NOW);
const isoAge = hours => new Date(NOW_MS - hours * HOUR).toISOString();
let seq = 0;

function entry(zone = 'faded', ageHours = 2500, extra = {}) {
  const id = extra.id ?? `m-${(++seq).toString(16).padStart(11, '0')}`;
  const at = isoAge(ageHours);
  return {
    id,
    file: zone === 'faded' ? 'faded.md' : 'facts.md',
    zone,
    tags: extra.tags ?? ['项目', '普通'],
    lastReinforcedAt: extra.lastReinforcedAt ?? at,
    rep: extra.rep ?? 0,
    confidence: '高',
    pin: extra.pin ?? false,
    fadeCandidateAt: extra.fadeCandidateAt ?? null,
    fadedAt: zone === 'faded' ? (extra.fadedAt ?? isoAge(200)) : null,
    createdAt: extra.createdAt ?? at,
    topic: extra.topic ?? `主题-${id}`,
    summary: extra.summary ?? `摘要-${id}`,
  };
}
const at = offsetHours => new Date(NOW_MS + offsetHours * HOUR).toISOString();

// ================================================================ A. 熔断限额内分批

test('A1 21 条热区同时到期：本轮移冷 20 留 1 下轮，warning 可见且带拟/实/顺延', () => {
  const entries = Array.from({ length: 21 }, () => entry('hot', 1000, { fadeCandidateAt: isoAge(2), createdAt: isoAge(2000) }));
  const config = resolveConfig({ protect_hours: 24 });
  const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
  const faded = plan.transitions.filter(t => t.kind === 'fade');
  assert.equal(faded.length, 20, '限额内放行 20，不再 21>20 全停');
  assert.equal(plan.entries.filter(e => e.zone === 'hot').length, 1, '剩 1 条留在热区');
  assert.equal(plan.entries.filter(e => e.zone === 'faded').length, 20);
  assert.match(plan.warning, /fuse-fade/);
  assert.match(plan.warning, /拟21 实20 顺延1/);
  assert.equal(plan.warning, 'fuse-fade 拟21 实20 顺延1');
  // 报告/decay-report 可见
  const archive = planHourlyArchive({ entries, hits: [], hour: '2026-12-21T15:00:00.000Z', now: NOW, clockStable: true, config });
  assert.match(archive.reportLine, /fuse-fade 拟21 实20 顺延1/);
  assert.match(archive.reportLine, /移入回收站 0/);
  assert.equal(archive.warning, plan.warning);
  // 下轮把剩的 1 条移冷，不再告警
  const next = planHour({ entries: plan.entries, hits: new Map(), now: at(1), clockStable: true, config });
  assert.equal(next.transitions.filter(t => t.kind === 'fade').length, 1);
  assert.equal(next.warning, null);
  assert.equal(next.entries.filter(e => e.zone === 'hot').length, 0);
});

test('A2 10 条冷区 3 条到期：本轮移入回收站 2 留 1，后续轮完成', () => {
  const entries = [0, 1, 2].map(i => entry('faded', 2500 + i * 100))
    .concat([3, 4, 5, 6, 7, 8, 9].map(i => entry('faded', 1000 + i)));
  const config = resolveConfig({});
  const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
  const trashed = plan.transitions.filter(t => t.kind === 'trash');
  assert.equal(trashed.length, 2);
  assert.equal(plan.entries.length, 8);
  assert.equal(plan.warning, 'fuse-trash 拟3 实2 顺延1');
  assert.equal(plan.trashReasons.size, 2);
  for (const reason of plan.trashReasons.values()) assert.equal(reason.reason, 'natural');
  // 稳定顺序：最久未强化（最弱）的先走
  const left = new Set(plan.entries.map(e => e.id));
  assert.ok(!left.has(entries[1].id) && !left.has(entries[2].id), '最弱的 2 条（最久未强化）先移入回收站');
  assert.ok(left.has(entries[0].id), '较新的到期条目顺延下轮');
  const next = planHour({ entries: plan.entries, hits: new Map(), now: at(1), clockStable: true, config });
  assert.equal(next.transitions.filter(t => t.kind === 'trash').length, 1);
  assert.equal(next.warning, null);
  assert.equal(next.entries.length, 7);
});

test('A3 小库也能推进：3 条冷区到期每轮至少 1 条，3 轮清完', () => {
  const entries = [0, 1, 2].map(i => entry('faded', 2500 + i * 100));
  const config = resolveConfig({});
  let current = entries;
  const counts = [];
  for (let i = 0; i < 3; i += 1) {
    const plan = planHour({ entries: current, hits: new Map(), now: at(i), clockStable: true, config });
    const trashed = plan.transitions.filter(t => t.kind === 'trash').length;
    counts.push(trashed);
    if (i === 0) {
      assert.match(plan.warning, /fuse-trash 拟3 实1 顺延2/);
    }
    current = plan.entries;
  }
  assert.deepEqual(counts, [1, 1, 1], '每轮推进 1 条，不再 3>floor(0.6) 全停');
  assert.equal(current.length, 0);
});

test('A4 前瞻不再永久自锁：到期条数超过熔断额度时逐小时收敛到清空', () => {
  // 复现审计 2029-04-22 卡点：23 条冷区里 5 条到期，旧逻辑 floor(min(0.2×23,20))=4 → 5>4 全停。
  const config = resolveConfig({ protect_hours: 0 });
  const entries = [
    ...Array.from({ length: 5 }, (_, i) => entry('faded', 2600 + i, { createdAt: isoAge(5000), fadedAt: isoAge(3000) })),
    ...Array.from({ length: 18 }, (_, i) => entry('faded', 1500 + i, { createdAt: isoAge(5000), fadedAt: isoAge(3000) })),
  ];
  const pinned = entry('hot', 5000, { pin: true });
  let current = [...entries, pinned];
  const first = planHour({ entries: current, hits: new Map(), now: NOW, clockStable: true, config });
  assert.equal(first.transitions.filter(t => t.kind === 'trash').length, 4, 'floor(min(0.2×23,20))=4，5 条里先删 4');
  assert.match(first.warning, /fuse-trash 拟5 实4 顺延1/);
  current = first.entries;
  let skippedWarnings = 0;
  for (let hour = 1; hour < 5000 && current.length > 1; hour += 1) {
    const plan = planHour({ entries: current, hits: new Map(), now: at(hour), clockStable: true, config });
    if (plan.warning !== null) skippedWarnings += 1;
    current = plan.entries;
  }
  assert.equal(current.length, 1, '最终只剩置顶条目，不再有永远清不掉的冷区');
  assert.equal(current[0].id, pinned.id);
  assert.ok(skippedWarnings < 5000);
});

test('A5 自定义 guard 只实现整批 authorize 时保持旧兼容语义', () => {
  const config = resolveConfig({});
  const entries = Array.from({ length: 21 }, () => entry('hot', 1000, { fadeCandidateAt: isoAge(2), createdAt: isoAge(2000) }));
  const inside = (extra = {}) => ({ id: `m-${extra.n ?? 'x'}`, kind: 'fade', before: entries[0], after: entries[0] });
  const denyGuard = { authorize: () => ({ fade: { allowed: false, reason: 'fuse-fade' }, trash: { allowed: true } }) };
  const denied = guardTransitions(entries, [inside()], denyGuard);
  assert.equal(denied.transitions.length, 0);
  assert.equal(denied.warning, 'fuse-fade');
  const allowGuard = { authorize: () => ({ fade: { allowed: true }, trash: { allowed: true } }) };
  assert.equal(guardTransitions(entries, [inside()], allowGuard).transitions.length, 1);
  // 默认 guard 的中央限额公式
  const limits = fuseLimits(entries, resolveConfig({ fuse_ratio: 0.2, fade_fuse_floor: 20 }));
  assert.equal(limits.fade, 20);
  assert.equal(fuseLimits([entry('faded', 2500), entry('faded', 2400), entry('faded', 2300)], resolveConfig({})).trash, 1);
  // authorize 仍可用于旧调用方（超限整批拒绝，判断阈值已换成新上限）
  const guard = createTransitionGuard(config);
  const trans = entries.map((e, i) => ({ id: e.id, kind: 'fade', before: e, after: { ...e, zone: 'faded' }, n: i }));
  assert.equal(guard.authorize(entries, trans).fade.allowed, false);
  assert.equal(guard.authorize(entries, trans.slice(0, 20)).fade.allowed, true);
});

// ================================================================ B. 共享单轮预算 + 满库恢复

test('B1 容量 100 / 冷区上限 50 / 120 条全到期：单轮只移出 20 而非 40', () => {
  const config = resolveConfig({ memory_max_entries: 100, faded_max_lines: 50, protect_hours: 0 });
  assert.equal(maxTrashPerRound(config), 20);
  const entries = Array.from({ length: 120 }, (_, i) => entry('faded', 3000 + i));
  const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
  const trashed = plan.transitions.filter(t => t.kind === 'trash');
  assert.equal(trashed.length, 20, '自然熔断与容量/冷区预算合计只移出 20 条，不再 20+20=40');
  assert.equal(plan.entries.length, 100);
  assert.equal(plan.warning, 'fuse-trash 拟120 实20 顺延100');
  // 已排入自然删除顺延队列的条目不再被容量/冷区通道重复回收
  assert.equal([...plan.trashReasons.values()].every(item => item.reason === 'natural'), true);
  // planCapacity 没有自然删除通道，同样共享一份预算：总量 20 条 + 冷区 0 条
  const capPlan = planCapacity({ entries, now: NOW, clockStable: true, config });
  assert.equal(capPlan.transitions.filter(t => t.kind === 'trash').length, 20);
  assert.equal(capPlan.entries.length, 100);
});

test('B2 未到自然删除线的 130 条冷区：总量回收与冷区回收共享预算，不叠加', () => {
  const config = resolveConfig({
    memory_max_entries: 100, faded_max_lines: 50, protect_hours: 0,
    fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
  });
  const entries = Array.from({ length: 130 }, (_, i) => entry('faded', 500 + (i % 50)));
  const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
  const trashed = plan.transitions.filter(t => t.kind === 'trash');
  assert.equal(trashed.length, 20, '总量超 30 先删 20；冷区超限再想删时预算已用尽');
  assert.equal(plan.entries.length, 110);
  assert.equal([...plan.trashReasons.values()].every(item => item.reason === 'capacity' && item.detail === 'over-total'), true);
  assert.equal(plan.warning, null);
});

test('B3 恰好满库：100 / 1800 / 2600 三档自动回收合格冷区约 5% 缓冲，admissionPaused=false', () => {
  const tiers = [[100, 20, 80, 5], [1800, 324, 1476, 90], [2600, 468, 2132, 130]];
  for (const [capacity, hotCount, coldCount, buffer] of tiers) {
    const config = resolveConfig({
      memory_max_entries: capacity, protect_hours: 0,
      fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
    });
    // 热区全置顶（永不降级），冷区为可回收最弱者
    const entries = [
      ...Array.from({ length: hotCount }, () => entry('hot', 100, { pin: true })),
      ...Array.from({ length: coldCount }, (_, i) => entry('faded', 500 + (i % 60))),
    ];
    assert.equal(entries.length, capacity);
    const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
    const trashed = plan.transitions.filter(t => t.kind === 'trash');
    assert.equal(trashed.length, buffer, `容量 ${capacity} 档应腾出 ${buffer} 条缓冲`);
    assert.equal(plan.entries.length, capacity - buffer);
    assert.equal(plan.admissionPaused, false, `容量 ${capacity} 档腾出缓冲后准入应恢复`);
    assert.equal(plan.entries.filter(e => e.zone === 'hot' && e.pin).length, hotCount, '置顶热区一条不动');
    assert.equal(plan.entries.filter(e => e.zone === 'faded').length, coldCount - buffer);
    for (const transition of trashed) {
      assert.equal(transition.before.zone, 'faded');
      assert.equal(transition.before.pin, false);
      assert.equal(plan.trashReasons.get(transition.id)?.reason, 'faded-trim');
      assert.equal(plan.trashReasons.get(transition.id)?.detail, 'full-buffer');
    }
    // planCapacity 同口径
    const capPlan = planCapacity({ entries, now: NOW, clockStable: true, config });
    assert.equal(capPlan.transitions.length, buffer);
    assert.equal(capPlan.entries.length, capacity - buffer);
    assert.equal(capPlan.admissionPaused, false);
  }
});

test('B4 全置顶或冷区全在保护期：满库仍如实暂停准入，不误删', () => {
  const base = {
    memory_max_entries: 100, protect_hours: 48,
    fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
  };
  // 全置顶
  {
    const config = resolveConfig({ ...base, protect_hours: 0 });
    const entries = Array.from({ length: 100 }, () => entry('hot', 100, { pin: true }));
    const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
    assert.equal(plan.transitions.length, 0);
    assert.equal(plan.entries.length, 100);
    assert.equal(plan.admissionPaused, true);
    const cap = planCapacity({ entries, now: NOW, clockStable: true, config });
    assert.equal(cap.transitions.length, 0);
    assert.equal(cap.admissionPaused, true);
  }
  // 冷区都在保护期内（创建 < 48h）
  {
    const config = resolveConfig(base);
    const entries = [
      ...Array.from({ length: 20 }, () => entry('hot', 100, { pin: true })),
      ...Array.from({ length: 80 }, () => entry('faded', 1, { createdAt: isoAge(1) })),
    ];
    for (const e of entries) e.lastReinforcedAt = isoAge(100);
    const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
    assert.equal(plan.transitions.length, 0, '保护期内的冷区不得为腾缓冲被删');
    assert.equal(plan.entries.length, 100);
    assert.equal(plan.admissionPaused, true);
  }
});

test('B5 超总量后恰好满库：低档位仍只删到共享预算，不翻倍；纯热区满库不误删热区', () => {
  // 容量 100，105 条冷区（未到自然线），faded_max_lines=99：超量 5 后冷区 100 仍超 1，
  // 满库再腾 5 条缓冲 → 共享预算内合计 10 条
  const config = resolveConfig({
    memory_max_entries: 100, faded_max_lines: 99, protect_hours: 0,
    fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
  });
  const cold = Array.from({ length: 105 }, (_, i) => entry('faded', 500 + i));
  const plan = planCapacity({ entries: cold, now: NOW, clockStable: true, config });
  assert.equal(plan.transitions.length, 10, '超量 5 + 满库缓冲 5，合计受共享预算约束');
  assert.equal(plan.entries.length, 95);
  assert.equal(plan.admissionPaused, false);
  // 只有热区（无冷区）且恰好满：不删热区，保持暂停（旧行为保持）
  const hotOnly = Array.from({ length: 100 }, (_, i) => entry('hot', 100 + i, { createdAt: isoAge(500) }));
  const hotPlan = planHour({
    entries: hotOnly, hits: new Map(), now: NOW, clockStable: true,
    config: resolveConfig({
      memory_max_entries: 100, index_max_rows: 100, protect_hours: 0,
      fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
    }),
  });
  assert.equal(hotPlan.transitions.length, 0);
  assert.equal(hotPlan.entries.length, 100);
  assert.equal(hotPlan.admissionPaused, true);
  // 旧断言保持：4 条热区 / 容量 3，超量删 1 条最弱热区后停在 3 条，无冷区可腾缓冲 → 仍暂停
  const c3 = resolveConfig({
    memory_max_entries: 3, protect_hours: 0,
    fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
  });
  const hot4 = [100, 90, 80, 70].map(age => entry('hot', age, { createdAt: isoAge(500) }));
  const p3 = planHour({ entries: hot4, hits: new Map(), now: NOW, clockStable: true, config: c3 });
  assert.equal(p3.entries.length, 3);
  assert.equal(p3.admissionPaused, true);
  // 冷却/保护口径不变：proposeCapacityTrash 在恰好等于上限时仍只负责超量部分
  const decay = createDecayPolicy(resolveConfig({ memory_max_entries: 5, faded_max_lines: 3, protect_hours: 0 }));
  const five = [entry('hot', 10), entry('faded', 900), entry('faded', 800), entry('faded', 700), entry('faded', 600)];
  const trim = proposeFadedTrim({ entries: five, now: NOW, decay, config: resolveConfig({ memory_max_entries: 5, faded_max_lines: 3, protect_hours: 0 }) });
  assert.equal(trim.length, 1, '满库 5 条时冷区回收腾 1 条缓冲');
  const cap = resolveConfig({ memory_max_entries: 5, faded_max_lines: 3, protect_hours: 0 });
  assert.deepEqual(proposeCapacityTrash({ entries: five, now: NOW, decay, config: cap }), [], '恰好等于总上限时总量通道不提案');
});

// ================================================================ D. 保留期显式分类

test('D1 保留期显式分类：精确标签/显式类别触发，来源/元信息与子串派生归 normal', () => {
  const e = (tags, extra = {}) => entry('hot', 10, { tags, ...extra });
  assert.equal(classifyRetention(e(['版本', '发布'])), 'ephemeral');
  assert.equal(classifyRetention(e(['临时'])), 'ephemeral');
  assert.equal(classifyRetention(e(['测试'])), 'ephemeral');
  assert.equal(classifyRetention(e(['偏好'])), 'preference');
  assert.equal(classifyRetention(e(['用户习惯', '对话约定'])), 'preference');
  assert.equal(classifyRetention(e(['长期'])), 'preference');
  // 易失型不再子串命中：带词根的派生标签归普通保留（比旧规则更晚到期，不会更早删）
  assert.equal(classifyRetention(e(['安装包'])), 'normal');
  assert.equal(classifyRetention(e(['测试环境部署说明'])), 'normal');
  assert.equal(classifyRetention(e(['版本号'])), 'normal');
  // 偏好：规范化类别词锚定在标签首/尾仍按偏好；紧邻否定的不算（非偏好/不规则）
  assert.equal(classifyRetention(e(['前端设计偏好'])), 'preference');
  assert.equal(classifyRetention(e(['规则意识'])), 'preference');
  assert.equal(classifyRetention(e(['流程约定'])), 'preference');
  assert.equal(classifyRetention(e(['非偏好'])), 'normal');
  assert.equal(classifyRetention(e(['不规则'])), 'normal');
  // 记忆迁移 / 外部导入归普通保留
  assert.equal(classifyRetention(e(['记忆迁移'])), 'normal');
  assert.equal(classifyRetention(e(['外部导入'])), 'normal');
  assert.equal(classifyRetention(e(['迁移'])), 'normal');
  // 显式类别（大小写/全半角/空白/不同分隔符）
  assert.equal(classifyRetention(e(['retention:ephemeral'])), 'ephemeral');
  assert.equal(classifyRetention(e(['Retention = Preference'])), 'preference');
  assert.equal(classifyRetention(e(['类别：临时'])), 'ephemeral');
  assert.equal(classifyRetention(e(['category:normal'])), 'normal');
  // 优先级：置顶 > 偏好 > 易失
  assert.equal(classifyRetention(e(['临时'], { pin: true })), 'sticky');
  assert.equal(classifyRetention(e(['临时', '约定'])), 'preference');
  assert.equal(retentionMultiplier(e(['记忆迁移'])), 1, '记忆迁移不再按易失 0.5 倍率');
  assert.equal(retentionMultiplier(e(['临时'])), 0.5);
});

test('D2 现有条目不改数据即时重算：记忆迁移按普通保留（有效年龄不变），显式临时仍 ×2 折算', () => {
  const config = resolveConfig({});
  const decay = createDecayPolicy(config);
  const ageHours = 2400;
  const migrated = entry('faded', ageHours, { tags: ['记忆迁移'], createdAt: isoAge(ageHours) });
  const ephemeral = entry('faded', ageHours, { tags: ['临时'], createdAt: isoAge(ageHours) });
  const normalMig = decay.evaluate(migrated, NOW);
  const normalEph = decay.evaluate(ephemeral, NOW);
  assert.equal(classifyRetention(migrated), 'normal');
  assert.equal(classifyRetention(ephemeral), 'ephemeral');
  assert.ok(Math.abs(normalMig.effectiveAgeHours - ageHours) < 1e-9, '记忆迁移按 normal：有效年龄 = 实际年龄');
  assert.ok(Math.abs(normalEph.effectiveAgeHours - ageHours * 2) < 1e-9, '临时仍按易失 0.5 倍率：有效年龄翻倍');
  // 下午/未来续期照旧：未来时间戳被钳到 0
  const future = decay.evaluate(entry('faded', 10, { tags: ['临时'], lastReinforcedAt: at(5) }), NOW);
  assert.equal(future.clamped, true);
  assert.equal(future.strength, 1);
});

// ================================================================ H. 仅 used/confirmed 计入强化

function hit(id, stage, minute = 0, extra = {}) {
  return {
    session: 's', id,
    injectedAt: `2026-12-17T06:${String(minute).padStart(2, '0')}:00.000Z`,
    match: 'exact', score: 3, clue: 'normal', stage, ...extra,
  };
}
const HOUR0 = '2026-12-17T06:00:00.000Z';
const NOWH = '2026-12-17T07:00:00.000Z';

test('H1 强化阶段：仅 confirmed / used 计入，共用每小时上限；injected 不再强化', () => {
  assert.deepEqual([...REINFORCING_STAGES], ['confirmed', 'used']);
  const injectedOnly = aggregateHits(Array.from({ length: 8 }, (_, m) => hit('m-1', 'injected', m)), HOUR0, 3);
  assert.equal(injectedOnly.size, 0, '仅 injected 不产生强化条目');
  for (const stage of ['confirmed', 'used']) {
    const grouped = aggregateHits(Array.from({ length: 8 }, (_, m) => hit('m-1', stage, m)), HOUR0, 3);
    assert.equal(grouped.get('m-1')?.increment, 3, `${stage} 受 cap 约束`);
  }
  const mixed = aggregateHits([
    hit('m-1', 'injected', 0), hit('m-1', 'injected', 1),
    hit('m-1', 'used', 2), hit('m-1', 'confirmed', 3), hit('m-1', 'used', 4),
  ], HOUR0, 3);
  assert.equal(mixed.get('m-1')?.increment, 3, 'used + confirmed 合计受 cap，injected 不占额度');
  assert.equal(mixed.get('m-1')?.lastHitAt, '2026-12-17T06:04:00.000Z');
  // 旧口径仅作显式兼容选项
  const legacy = aggregateHits(Array.from({ length: 8 }, (_, m) => hit('m-1', 'injected', m)), HOUR0, 3, { stages: ['injected', 'confirmed', 'used'] });
  assert.equal(legacy.get('m-1')?.increment, 3);
  assert.throws(() => aggregateHits([hit('m-1', 'confirmed')], HOUR0, 3, { stages: [] }), RangeError);
  assert.equal(aggregateHits([hit('m-1', 'confirmed'), hit('m-1', 'injected', 1, { clue: 'strong' })], HOUR0, 3).get('m-1')?.strong, false, 'injected 的 strong 不参与聚合');
  assert.equal(aggregateHits([hit('m-1', 'confirmed')], HOUR0, 0).get('m-1')?.increment, 0);
});

test('H2 归档计划：injected 不涨 rep/不刷新/不触发 strong 复活；confirmed 与 used 正常强化', () => {
  const config = resolveConfig({
    protect_hours: 0, rep_per_hour_cap: 3,
    fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
  });
  const faded = entry('faded', 400, { id: 'm-1', createdAt: isoAge(1000), lastReinforcedAt: isoAge(400), rep: 0 });
  const withInjected = planHourlyArchive({
    entries: [faded], hits: [hit('m-1', 'injected', 0, { clue: 'strong' })], hour: HOUR0, now: NOWH, clockStable: true, config,
  });
  assert.equal(withInjected.reinforced, 0);
  assert.equal(withInjected.transitionCounts.revived, 0, 'injected 的 strong 不再复活冷区条目');
  const stayed = withInjected.entries.find(item => item.id === 'm-1');
  assert.equal(stayed.zone, 'faded');
  assert.equal(stayed.rep, 0);
  assert.equal(stayed.lastReinforcedAt, isoAge(400), 'injected 不刷新 lastReinforcedAt');
  for (const stage of ['confirmed', 'used']) {
    const normal = planHourlyArchive({
      entries: [faded], hits: [hit('m-1', stage, 0, { clue: 'strong' })], hour: HOUR0, now: NOWH, clockStable: true, config,
    });
    const after = normal.entries.find(item => item.id === 'm-1');
    assert.equal(normal.reinforced, 1, `${stage} 计入强化`);
    assert.equal(after.rep, 1);
    assert.equal(after.lastReinforcedAt, '2026-12-17T06:00:00.000Z');
    assert.equal(after.zone, 'hot', 'confirmed/used 的 strong 命中照旧复活');
    assert.equal(normal.transitionCounts.revived, 1);
  }
  // 8 条 confirmed 同小时仍受 rep_per_hour_cap=3 限制
  const capped = planHourlyArchive({
    entries: [faded], hits: Array.from({ length: 8 }, (_, m) => hit('m-1', 'confirmed', m)), hour: HOUR0, now: NOWH, clockStable: true, config,
  });
  assert.equal(capped.entries.find(item => item.id === 'm-1').rep, 3);
  assert.equal(capped.entries.find(item => item.id === 'm-1').lastReinforcedAt, '2026-12-17T06:07:00.000Z');
});
