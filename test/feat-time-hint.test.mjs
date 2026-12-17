/**
 * 时间感知查询扩展：「昨天 / 上周 / 最近 3 天」圈出时间窗，窗内加分、窗外降分。
 *
 * 钉住四件事：
 * 1. 时间词解析出正确的时区时间窗（周一为一周起点）；
 * 2. 没有时间词时返回 null，召回行为与以前完全一致（不加分也不降分）；
 * 3. 窗内条目排在窗外条目之前（同分情况下靠乘数分高低）；
 * 4. 时间戳非法的条目不掉分也不加分——按窗外处理，不让坏数据白拿加分。
 *
 * 所有期望都用显式时区 Asia/Shanghai 的固定 UTC 字符串表达，不依赖宿主本地时区
 * （TZ=UTC 下同样通过）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseTimeHint, recallFromIndex } from '../dist/core/recall.js';
import { resolveConfig } from '../dist/config.js';

const TZ = 'Asia/Shanghai';
/** 2026-12-10 10:00（上海，周四） */
const NOW_ISO = '2026-12-10T02:00:00.000Z';
/** 上海本地时间（+08:00，12 月无夏令时）→ UTC ISO。 */
const shanghai = local => new Date(`${local}+08:00`).toISOString();
const CONFIG = resolveConfig({ display_timezone: TZ });

test('今天 / 昨天 / 前天', () => {
    const today = parseTimeHint(['今天'], NOW_ISO, TZ);
    assert.equal(today.label, '今天');
    assert.equal(today.since, shanghai('2026-12-10T00:00:00'));
    assert.equal(today.until, NOW_ISO);
    const yesterday = parseTimeHint(['昨天'], NOW_ISO, TZ);
    assert.equal(yesterday.since, shanghai('2026-12-09T00:00:00'));
    assert.equal(yesterday.until, shanghai('2026-12-10T00:00:00'));
    const dayBefore = parseTimeHint(['前天'], NOW_ISO, TZ);
    assert.equal(dayBefore.since, shanghai('2026-12-08T00:00:00'));
    assert.equal(dayBefore.until, shanghai('2026-12-09T00:00:00'));
});

test('本周从周一算起，上周是前一个周一之前', () => {
    const week = parseTimeHint(['本周'], NOW_ISO, TZ);
    assert.equal(week.since, shanghai('2026-12-07T00:00:00'), '2026-12-07 是周一');
    assert.equal(week.until, NOW_ISO);
    const last = parseTimeHint(['上周'], NOW_ISO, TZ);
    assert.equal(last.label, '上周');
    assert.equal(last.since, shanghai('2026-11-30T00:00:00'));
    assert.equal(last.until, shanghai('2026-12-07T00:00:00'));
});

test('上个月 / 这个月', () => {
    const lastMonth = parseTimeHint(['上个月'], NOW_ISO, TZ);
    assert.equal(lastMonth.label, '上个月');
    assert.equal(lastMonth.since, shanghai('2026-11-01T00:00:00'));
    assert.equal(lastMonth.until, shanghai('2026-12-01T00:00:00'));
    const thisMonth = parseTimeHint(['本月'], NOW_ISO, TZ);
    assert.equal(thisMonth.label, '这个月');
    assert.equal(thisMonth.since, shanghai('2026-12-01T00:00:00'));
    assert.equal(thisMonth.until, NOW_ISO);
});

test('最近 N 天：带数字用数字，不带默认 7 天', () => {
    assert.equal(parseTimeHint(['最近', '3', '天'], NOW_ISO, TZ).label, '最近3天');
    const bare = parseTimeHint(['最近'], NOW_ISO, TZ);
    assert.equal(bare.label, '最近7天');
    assert.equal(bare.since, new Date(Date.parse(NOW_ISO) - 7 * 86_400_000).toISOString());
    const hint = parseTimeHint(['最近', '3'], NOW_ISO, TZ);
    const spanDays = (Date.parse(hint.until) - Date.parse(hint.since)) / 86_400_000;
    assert.ok(Math.abs(spanDays - 3) < 1e-6);
});

test('没有时间词返回 null', () => {
    assert.equal(parseTimeHint(['配色', '偏好'], NOW_ISO, TZ), null);
    assert.equal(parseTimeHint([], NOW_ISO, TZ), null);
});

function makeEntry(id, createdAt, summary = '配色偏好：主色 #F0F1F6') {
    return {
        id, topic: '配色', summary, tags: ['配色'],
        rep: 0, pin: false, zone: 'hot',
        lastReinforcedAt: NOW_ISO, createdAt,
    };
}

test('时间词生效时，窗内条目排在窗外之前', () => {
    const decay = { evaluate: () => ({ strength: 0.9, effectiveAgeHours: 0, clamped: false }) };
    const entries = [
        makeEntry('m-old', '2026-10-01T00:00:00.000Z'),
        makeEntry('m-lastweek', '2026-12-03T00:00:00.000Z'),
    ];
    const results = recallFromIndex(entries, { tokens: ['配色', '上周'] }, NOW_ISO, decay, CONFIG);
    assert.deepEqual(results.map(item => item.id), ['m-lastweek', 'm-old']);
    // 乘数：窗内 1.25、窗外 0.85（raw 分相同）
    const inside = results.find(item => item.id === 'm-lastweek').score;
    const outside = results.find(item => item.id === 'm-old').score;
    assert.ok(inside > outside);
    assert.ok(Math.abs(inside / outside - 1.25 / 0.85) < 1e-9);
});

test('没有时间词时行为与原来一致（不加权）', () => {
    const decay = { evaluate: () => ({ strength: 0.9, effectiveAgeHours: 0, clamped: false }) };
    const entries = [
        makeEntry('m-old', '2026-10-01T00:00:00.000Z'),
        makeEntry('m-lastweek', '2026-12-03T00:00:00.000Z'),
    ];
    const results = recallFromIndex(entries, { tokens: ['配色'] }, NOW_ISO, decay, CONFIG);
    assert.equal(results.length, 2);
    // 同分 → 按 id 字典序
    assert.deepEqual(results.map(item => item.id), ['m-lastweek', 'm-old']);
});

test('时间戳非法的条目按窗外处理', () => {
    const decay = { evaluate: () => ({ strength: 0.9, effectiveAgeHours: 0, clamped: false }) };
    const entries = [
        makeEntry('m-broken', 'not-a-date'),
        makeEntry('m-today', '2026-12-10T01:00:00.000Z'),
    ];
    const results = recallFromIndex(entries, { tokens: ['配色', '今天'] }, NOW_ISO, decay, CONFIG);
    assert.equal(results[0].id, 'm-today');
});
