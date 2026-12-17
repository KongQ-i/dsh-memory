/**
 * 召回匹配/时间解析回归（B5 / B7 / B8 / B9 / B14，方案 B 的匹配与时间原语）。
 *
 * 覆盖：
 * - B7：分词只在连续 CJK 字符间生成 2-gram；摘要按完整词边界，忽略纯数字/短碎片；
 * - B9：连字符/下划线/空格/多词标签可以拿到 exact，且不放宽成任意包含；
 * - B5：最近 N 天只取与“最近”相邻的数量/单位（周/月/年/小时/中文数字）；
 * - B8：时间窗按显式时区（config.display_timezone）算日界/周界/月界，含 DST；
 * - B14：引号内“最近记住”等文案、非时长“最近 30 条”不触发；支持多词区间/并集；
 * - 旧 tokens-only 调用继续可用；tokenize 返回的数组携带原文，可被时间/短语解析复用；
 * - recallFromIndex 透传 text 与 display_timezone；recallWithPartitions 不再硬截断。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { tokenize, normalizePhrase, phraseAtoms } from '../dist/core/tokenize.js';
import {
    parseTimeHint, matchTags, countSummaryWordHits,
} from '../dist/core/text-match.js';
import { recallFromIndex, recallWithPartitions, partitionByTags } from '../dist/core/recall.js';
import { rankRecallByTokens } from '../dist/core/ranking.js';
import { resolveConfig } from '../dist/config.js';

const DAY_MS = 86_400_000;
const NOW = '2026-12-17T18:00:00.000Z';
const SHANGHAI = 'Asia/Shanghai';

function expectTime(tokens, now, timeZone, text) {
    const hint = parseTimeHint(tokens, now, timeZone, text);
    assert.ok(hint, '应当解析出时间窗');
    return hint;
}

// ---------------------------------------------------------------------------
// B7：tokenize 只产生连续 CJK 2-gram，不产生跨文字碎片
// ---------------------------------------------------------------------------

test('B7·分词：不产生跨中英/数字的 bu、ug、在b 碎片', () => {
    assert.deepEqual(tokenize('修复BUG'), ['修复', 'bug']);
    assert.deepEqual(tokenize('存在bug'), ['存在', 'bug']);
    for (const bad of ['bu', 'ug', '复b', '在b', 'g'])
        assert.ok(!tokenize('修复BUG 存在bug').includes(bad), `不应产生 ${bad}`);

    const tokens = tokenize('升级到 2.0 后怎么配置');
    assert.ok(tokens.includes('2') && tokens.includes('0'));
    assert.ok(!tokens.includes('2.0'));
    assert.ok(tokens.includes('配置'));
    assert.ok(tokens.includes('后怎么配置'));
});

test('B7·分词：拉丁/数字整词、CJK 整段与 2-gram 保序去重', () => {
    assert.deepEqual(tokenize('dsh-memory'), ['dsh', 'memory']);
    assert.deepEqual(tokenize('memory_recall'), ['memory', 'recall']);
    assert.deepEqual(tokenize('OpenCode Go'), ['opencode', 'go']);
    assert.deepEqual(tokenize('DSH 配置'), ['dsh', '配置']);
    assert.deepEqual(tokenize('记忆插件'), ['记忆插件', '记忆', '忆插', '插件']);
    assert.deepEqual(tokenize('使用dsh-memory插件'), ['使用', 'dsh', 'memory', '插件']);
    assert.deepEqual(tokenize('发布发布'), ['发布发布', '发布', '布发']);
    assert.deepEqual(tokenize(''), []);
    // 连续 CJK run 内才生成 2-gram：英文 run 前后不产生跨文字 bigram
    assert.deepEqual(tokenize('abc中文'), ['abc', '中文']);
});

test('B7·分词：时间词 2-gram 不进入普通 tokens（整词仍保留为原子词）', () => {
    assert.deepEqual(tokenize('最近'), ['最近']);
    assert.ok(!tokenize('最近记住').includes('最近'));
    assert.ok(tokenize('最近记住').includes('最近记住'));
    assert.ok(!tokenize('上周到今天').includes('上周'));
    assert.ok(!tokenize('上周到今天').includes('今天'));
    assert.ok(tokenize('上周到今天').includes('上周到今天'));
});

test('短语归一化：连字符/下划线/空白等价', () => {
    assert.equal(normalizePhrase('DSH 配置'), 'dsh-配置');
    assert.equal(normalizePhrase('memory_recall'), 'memory-recall');
    assert.equal(normalizePhrase('  OpenCode   Go  '), 'opencode-go');
    assert.deepEqual(phraseAtoms('DSH 配置'), ['dsh', '配置']);
    assert.equal(normalizePhrase(''), '');
});

// ---------------------------------------------------------------------------
// B9：多词/连字符/下划线标签 exact
// ---------------------------------------------------------------------------

test('B9·连字符/下划线/空格/多词标签拿到 exact（含原文短语）', () => {
    const cases = [
        ['dsh-memory', 'dsh-memory'],
        ['memory_recall', 'memory_recall'],
        ['OpenCode Go', 'OpenCode Go'],
        ['DSH 配置', 'DSH 配置'],
    ];
    for (const [tag, query] of cases) {
        const tokens = tokenize(query);
        assert.equal(matchTags([tag], tokens, query), 'exact', `${query} + 原文`);
        assert.equal(matchTags([tag], tokens), 'exact', `${query} 经 tokenize 原文回退`);
        assert.equal(matchTags([tag], [...tokens]), 'exact', `${query} 纯原子词序列回退`);
    }
});

test('B9·标签短语可嵌在句中或被 CJK 紧邻，大小写/首尾空格不敏感', () => {
    assert.equal(matchTags(['dsh-memory'], tokenize('请检查 dsh-memory 配置'), '请检查 dsh-memory 配置'), 'exact');
    assert.equal(matchTags(['dsh-memory'], tokenize('用dsh-memory做召回'), '用dsh-memory做召回'), 'exact');
    assert.equal(matchTags(['OpenCode Go'], tokenize('OpenCode Go 与其它编辑器'), 'OpenCode Go 与其它编辑器'), 'exact');
    assert.equal(matchTags(['OpenCode Go'], tokenize('OpenCode Go语言'), 'OpenCode Go语言'), 'exact');
    assert.equal(matchTags(['DSH 配置'], tokenize('检查 DSH 配置 是否生效'), '检查 DSH 配置 是否生效'), 'exact');
    assert.equal(matchTags([' DSH-Memory '], tokenize('dsh-memory')), 'exact');
});

test('B9·不把任意包含/部分词/标点断开当成 exact', () => {
    assert.equal(matchTags(['记忆插件'], tokenize('记忆')), 'prefix');
    assert.equal(matchTags(['记忆插件'], tokenize('插件')), null);
    assert.equal(matchTags(['OpenCode Go'], tokenize('OpenCode')), 'prefix');
    assert.equal(matchTags(['OpenCode Go'], tokenize('Go')), null);
    // 标点是硬边界：逗号两边的两个词不拼成短语
    assert.equal(matchTags(['dsh-memory'], tokenize('dsh, memory'), 'dsh, memory'), 'prefix');
    // 更长的拉丁标识符内部不算完整标签
    assert.equal(matchTags(['dsh-memory'], tokenize('x-dsh-memory'), 'x-dsh-memory'), 'prefix');
    assert.equal(matchTags(['dsh-memory'], tokenize('dsh-memoryx'), 'dsh-memoryx'), 'prefix');
    // 原 exact/prefix null 语义不变
    assert.equal(matchTags(['发布', '部署'], ['发布']), 'exact');
    assert.equal(matchTags(['发布', '部署'], ['部']), 'prefix');
    assert.equal(matchTags(['发布'], ['部署']), null);
    assert.equal(matchTags(['发布'], []), null);
    assert.equal(matchTags(['DebUGging'], tokenize('bug')), null);
});

// ---------------------------------------------------------------------------
// B7：摘要词命中边界
// ---------------------------------------------------------------------------

test('B7·摘要：版本号数字、跨文字碎片、短词不再误命中', () => {
    assert.equal(countSummaryWordHits('A bundle was rebuilt for debugging', tokenize('修复BUG')), 0);
    assert.equal(countSummaryWordHits('2026-12-14 更新：默认配置已调整', tokenize('升级到 2.0 后怎么配置')), 1);
    assert.equal(countSummaryWordHits('Google Cloud project setup guide', tokenize('Do you know Go?')), 0);
    assert.equal(countSummaryWordHits('Google', tokenize('Go')), 0);
    assert.equal(countSummaryWordHits('使用 Go 开发', tokenize('Go')), 0);
    assert.equal(countSummaryWordHits('debugging bundle', tokenize('bug')), 0);
});

test('B7·摘要：完整英文词按词边界命中，CJK 二元组仍按子串', () => {
    assert.equal(countSummaryWordHits('线上修复 bug 后重新发布', tokenize('bug')), 1);
    assert.equal(countSummaryWordHits('修复BUG后重新发布', tokenize('修复BUG')), 2); // 修复 + bug
    assert.equal(countSummaryWordHits('dsh-memory 与 memory_recall', tokenize('dsh-memory')), 2);
    assert.equal(countSummaryWordHits('每周三灰度发布', ['每周', '灰度', '发布']), 3);
    assert.equal(countSummaryWordHits('每周三灰度发布', ['发布', '发布', '每周']), 2);
    assert.equal(countSummaryWordHits('默认配置已调整', tokenize('配置')), 1);
    assert.equal(countSummaryWordHits('默认配置已调整', ['配置', '配置']), 1);
    // 纯数字、单字符、超短拉丁碎片不参与摘要计分
    assert.equal(countSummaryWordHits('2026-12-14 2 0 更新', ['2', '0', '2026', '2.0.0']), 0);
    assert.equal(countSummaryWordHits('灰度发布', ['灰']), 0);
    assert.equal(countSummaryWordHits('灰度发布', ['发布', '发布']), 1);
    assert.equal(countSummaryWordHits('', tokenize('bug')), 0);
});

// ---------------------------------------------------------------------------
// B5：最近 N 天/周/月/年 只取与“最近”相邻的数量
// ---------------------------------------------------------------------------

test('B5·最近 N 天不被前面的版本号/数字带偏', () => {
    const q1 = '升级到 2.2.0 后，最近 30 天有哪些召回问题';
    for (const hint of [
        expectTime(tokenize(q1), NOW, SHANGHAI, q1),
        expectTime(tokenize(q1), NOW, SHANGHAI),
        expectTime(['升级到', '2', '2', '0', '后', '最近', '30', '天有哪些召回问题'], NOW, SHANGHAI),
    ]) {
        assert.equal(hint.label, '最近30天');
        assert.equal(hint.until, NOW);
        assert.equal(hint.since, new Date(Date.parse(NOW) - 30 * DAY_MS).toISOString());
    }

    const q2 = '最近 30 天 Dsh-memory 2.2.0 召回';
    assert.equal(expectTime(tokenize(q2), NOW, SHANGHAI, q2).label, '最近30天');
    // 没有相邻数字时回落默认 7 天，不捡前面的 2/2/0
    assert.equal(expectTime(['升级到', '2', '2', '0', '后', '最近'], NOW, SHANGHAI).label, '最近7天');
});

test('B5·最近一周/一个月/中文数字/小时等单位', () => {
    const spanDays = hint => (Date.parse(hint.until) - Date.parse(hint.since)) / DAY_MS;
    const week = expectTime(tokenize('最近一周'), NOW, SHANGHAI, '最近一周');
    assert.equal(week.label, '最近7天');
    assert.equal(spanDays(week), 7);
    const month = expectTime(tokenize('最近一个月'), NOW, SHANGHAI, '最近一个月');
    assert.equal(month.label, '最近30天');
    assert.equal(spanDays(month), 30);
    const twoWeeks = expectTime(tokenize('最近两周'), NOW, SHANGHAI, '最近两周');
    assert.equal(twoWeeks.label, '最近14天');
    const threeMonths = expectTime(tokenize('最近3个月'), NOW, SHANGHAI, '最近3个月');
    assert.equal(threeMonths.label, '最近90天');
    const year = expectTime(tokenize('最近一年'), NOW, SHANGHAI, '最近一年');
    assert.equal(year.label, '最近365天');
    const hours = expectTime(tokenize('最近两个小时'), NOW, SHANGHAI, '最近两个小时');
    assert.equal(hours.label, '最近2小时');
    assert.equal(Date.parse(hours.until) - Date.parse(hours.since), 2 * 3_600_000);
    assert.equal(expectTime(tokenize('最近几天'), NOW, SHANGHAI, '最近几天').label, '最近7天');
    // 旧 tokens-only 兼容
    assert.equal(expectTime(['最近', '3', '天'], NOW, SHANGHAI).label, '最近3天');
    assert.equal(expectTime(['最近', '3'], NOW, SHANGHAI).label, '最近3天');
    assert.equal(expectTime(['最近'], NOW, SHANGHAI).label, '最近7天');
    assert.equal(expectTime(['最近', '一周'], NOW, SHANGHAI).label, '最近7天');
});

test('B5·“最近”后不是时长（条/项/次记录）不触发', () => {
    assert.equal(parseTimeHint(tokenize('最近 30 条记录怎么召回'), NOW, SHANGHAI, '最近 30 条记录怎么召回'), null);
    assert.equal(parseTimeHint(tokenize('升级到 2.2.0 后，最近 30 条记录怎么召回'), NOW, SHANGHAI), null);
    assert.equal(parseTimeHint(tokenize('最近 30 次发布'), NOW, SHANGHAI, '最近 30 次发布'), null);
    assert.equal(parseTimeHint(['最近', '记住'], NOW, SHANGHAI), null);
});

// ---------------------------------------------------------------------------
// B8：按 display_timezone 计算日界/周界/月界（含 DST），不依赖宿主 TZ
// ---------------------------------------------------------------------------

test('B8·今天/本周/上周/月界按 Asia/Shanghai 与 UTC 分别计算', () => {
    const shToday = expectTime(['今天'], NOW, SHANGHAI);
    assert.equal(shToday.since, '2026-12-17T16:00:00.000Z'); // 上海 12-18 00:00
    assert.equal(shToday.until, NOW);
    assert.equal(expectTime(['今天'], NOW, 'UTC').since, '2026-12-17T00:00:00.000Z');
    assert.equal(expectTime(['今天'], NOW, 'America/New_York').since, '2026-12-17T05:00:00.000Z');

    const shWeek = expectTime(['本周'], NOW, SHANGHAI);
    assert.equal(shWeek.since, '2026-12-13T16:00:00.000Z'); // 上海周一 12-14 00:00
    assert.equal(expectTime(['本周'], NOW, 'UTC').since, '2026-12-14T00:00:00.000Z');
    const shLast = expectTime(['上周'], NOW, SHANGHAI);
    assert.equal(shLast.since, '2026-12-06T16:00:00.000Z');
    assert.equal(shLast.until, '2026-12-13T16:00:00.000Z');
    const utcLast = expectTime(['上周'], NOW, 'UTC');
    assert.equal(utcLast.since, '2026-12-07T00:00:00.000Z');
    assert.equal(utcLast.until, '2026-12-14T00:00:00.000Z');

    const lastMonth = expectTime(['上个月'], NOW, SHANGHAI);
    assert.equal(lastMonth.since, '2026-10-31T16:00:00.000Z'); // 上海 11-01 00:00
    assert.equal(lastMonth.until, '2026-11-30T16:00:00.000Z'); // 上海 12-01 00:00
    const thisMonth = expectTime(['这个月'], NOW, SHANGHAI);
    assert.equal(thisMonth.label, '这个月');
    assert.equal(thisMonth.since, '2026-11-30T16:00:00.000Z');
    // 默认时区为 Asia/Shanghai，不受进程 TZ 影响
    assert.deepEqual(parseTimeHint(['今天'], NOW), parseTimeHint(['今天'], NOW, SHANGHAI));
    assert.throws(() => parseTimeHint(['今天'], NOW, 'Not/AZone'), RangeError);
});

test('B8·夏令时切换日的当地 00:00 仍是合法日界（America/New_York）', () => {
    // 2026-03-08 美东进入夏令时；03-09 12:00Z = 当地 08:00（周一）
    const now = '2026-03-09T12:00:00.000Z';
    const yesterday = expectTime(['昨天'], now, 'America/New_York');
    assert.equal(yesterday.since, '2026-03-08T05:00:00.000Z'); // EST 00:00
    assert.equal(yesterday.until, '2026-03-09T04:00:00.000Z'); // EDT 00:00
    assert.equal((Date.parse(yesterday.until) - Date.parse(yesterday.since)) / 3_600_000, 23);
    assert.equal(expectTime(['今天'], now, 'America/New_York').since, '2026-03-09T04:00:00.000Z');
});

// ---------------------------------------------------------------------------
// B14：引号 UI 文案不触发；多时间词支持区间/并集
// ---------------------------------------------------------------------------

test('B14·引用 UI 文案“最近记住…”不触发时间窗', () => {
    const quoted = '〔选中元素〕…「最近记住 按强化时间…」';
    assert.equal(parseTimeHint(tokenize(quoted), NOW, SHANGHAI), null);
    assert.equal(parseTimeHint(tokenize(quoted), NOW, SHANGHAI, quoted), null);
    const asciiQuoted = '用户引用 "最近记住 3 天" 仅作界面说明';
    assert.equal(parseTimeHint(tokenize(asciiQuoted), NOW, SHANGHAI, asciiQuoted), null);
    const curlyQuoted = '“最近记住 2 周”是按钮文字';
    assert.equal(parseTimeHint(tokenize(curlyQuoted), NOW, SHANGHAI, curlyQuoted), null);
});

test('B14·普通“最近记住/最近查看”复合词不触发，独立“最近”仍触发', () => {
    assert.equal(parseTimeHint(tokenize('最近记住 按强化时间排序'), NOW, SHANGHAI, '最近记住 按强化时间排序'), null);
    assert.equal(parseTimeHint(tokenize('最近查看的文件'), NOW, SHANGHAI, '最近查看的文件'), null);
    assert.equal(expectTime(tokenize('我最近很忙，帮我看看配色'), NOW, SHANGHAI, '我最近很忙，帮我看看配色').label, '最近7天');
    assert.equal(expectTime(tokenize('最近怎么样'), NOW, SHANGHAI, '最近怎么样').label, '最近7天');
    // 无效的“最近记住”不影响同一句里真正的时间表达
    const mixed = expectTime(tokenize('最近记住 最近30天 的设置'), NOW, SHANGHAI, '最近记住 最近30天 的设置');
    assert.equal(mixed.label, '最近30天');
});

test('B14·多时间词区间“上周到今天 / 前天到昨天 / 昨天至今天”合并为并集', () => {
    const weekToToday = expectTime(tokenize('上周到今天'), NOW, SHANGHAI, '上周到今天');
    assert.equal(weekToToday.label, '上周到今天');
    assert.equal(weekToToday.since, '2026-12-06T16:00:00.000Z'); // 上周一 上海 00:00
    assert.equal(weekToToday.until, NOW);
    // tokenize 返回的数组自带原文，不显式传 text 也能解析区间
    assert.deepEqual(parseTimeHint(tokenize('上周到今天'), NOW, SHANGHAI), weekToToday);

    const beforeToYesterday = expectTime(tokenize('前天到昨天'), NOW, SHANGHAI, '前天到昨天');
    assert.equal(beforeToYesterday.label, '前天到昨天');
    assert.equal(beforeToYesterday.since, '2026-12-15T16:00:00.000Z'); // 上海 12-16 00:00
    assert.equal(beforeToYesterday.until, '2026-12-17T16:00:00.000Z'); // 上海 12-18 00:00

    const yesterdayToToday = expectTime(tokenize('昨天至今天'), NOW, SHANGHAI, '昨天至今天');
    assert.equal(yesterdayToToday.label, '昨天到今天');
    assert.equal(yesterdayToToday.since, '2026-12-16T16:00:00.000Z');
    assert.equal(yesterdayToToday.until, NOW);
});

test('B14·无连接词的多个时间词取窗口并集，不静默丢弃意图', () => {
    const both = expectTime(tokenize('上周和今天的配色'), NOW, SHANGHAI, '上周和今天的配色');
    assert.equal(both.label, '上周、今天');
    assert.equal(both.since, '2026-12-06T16:00:00.000Z');
    assert.equal(both.until, NOW);
    assert.deepEqual(expectTime(['上周', '今天'], NOW, SHANGHAI), both);
    const comma = expectTime(tokenize('上周，今天'), NOW, SHANGHAI, '上周，今天');
    assert.equal(comma.label, '上周、今天');
    assert.equal(comma.until, NOW);
});

test('时间解析边界：非法 now 返回 null；空 tokens 的原文仍可解析', () => {
    assert.equal(parseTimeHint(['今天'], 'not-a-date', SHANGHAI), null);
    assert.equal(parseTimeHint([], NOW, SHANGHAI), null);
    assert.deepEqual(parseTimeHint([], NOW, SHANGHAI, '今天'), expectTime(['今天'], NOW, SHANGHAI));
});

// ---------------------------------------------------------------------------
// 召回入口：透传 text/display_timezone，取消分区硬截断（B3/B5/B8 接线）
// ---------------------------------------------------------------------------

function makeEntry(id, createdAt, tags, summary = '发布流程') {
    return {
        id, file: 'facts.md', zone: 'hot', tags, lastReinforcedAt: NOW, rep: 0,
        confidence: '高', pin: false, fadeCandidateAt: null, fadedAt: null,
        createdAt, topic: '发布', summary,
    };
}

test('recallFromIndex：按 config.display_timezone 计算时间窗并读取 query.text', () => {
    const decay = { evaluate: () => ({ strength: 0.9, effectiveAgeHours: 0, clamped: false }) };
    // m-a：UTC 今天 12-17 05:00（落在 UTC 今天内、上海已是 12-17 13:00 → 上海“今天=12-18”窗外）
    // m-b：12-17 17:00（UTC 今天内，也在上海 12-18 的今天内）
    const entries = [
        makeEntry('m-a', '2026-12-17T05:00:00.000Z', ['发布']),
        makeEntry('m-b', '2026-12-17T17:00:00.000Z', ['发布']),
    ];
    const query = { tokens: tokenize('今天 发布'), text: '今天 发布' };
    const utcConfig = resolveConfig({ display_timezone: 'UTC' });
    const shConfig = resolveConfig({ display_timezone: SHANGHAI });

    const utcResults = recallFromIndex(entries, query, NOW, decay, utcConfig);
    const shResults = recallFromIndex(entries, query, NOW, decay, shConfig);
    // 旧调用只传 tokens（由 tokenize 产出、未带 text）：仍能还原原文并走同一时间窗
    const legacy = recallFromIndex(entries, { tokens: tokenize('今天 发布') }, NOW, decay, shConfig);
    assert.deepEqual(legacy.map(item => item.id), shResults.map(item => item.id));
    assert.deepEqual(legacy.map(item => item.score), shResults.map(item => item.score));
    assert.deepEqual(utcResults.map(item => item.id), ['m-a', 'm-b'], 'UTC 下两条都在窗内，同分按 id');
    assert.deepEqual(shResults.map(item => item.id), ['m-b', 'm-a'], '上海时区下 m-a 在窗外被降分');
    const utcA = utcResults.find(item => item.id === 'm-a').score;
    const utcB = utcResults.find(item => item.id === 'm-b').score;
    const shA = shResults.find(item => item.id === 'm-a').score;
    const shB = shResults.find(item => item.id === 'm-b').score;
    assert.ok(Math.abs(utcB / utcA - 1) < 1e-9);
    // 窗外 0.85 / 窗内 1.25：相对关系与旧乘数一致
    assert.ok(Math.abs((shB / shA) - (1.25 / 0.85)) < 1e-6);
});

test('recallFromIndex 委托 rankRecallByTokens；recallWithPartitions 不再硬截断全库结果', () => {
    const decay = { evaluate: () => ({ strength: 0.9, effectiveAgeHours: 0, clamped: false }) };
    const entries = [
        makeEntry('m-a1', NOW, ['发布方式'], '灰度发布流程'),
        makeEntry('m-a2', NOW, ['发布方式'], '灰度发布流程'),
        makeEntry('m-a3', NOW, ['发布计划'], '灰度发布计划'),
        makeEntry('m-outside', NOW, ['配色'], '灰度发布回滚方案'),
    ];
    const query = { tokens: tokenize('灰度 发布 回滚'), text: '灰度 发布 回滚' };
    const direct = rankRecallByTokens(entries, query.tokens, NOW, decay, resolveConfig({}), { text: query.text });
    const viaRecall = recallFromIndex(entries, query, NOW, decay, resolveConfig({}));
    assert.deepEqual(viaRecall.map(item => item.id), direct.map(item => item.id));
    assert.deepEqual(viaRecall.map(item => item.score), direct.map(item => item.score));

    // “发布”命中标签分区（pool=3 条），但 tags 不符的 m-outside 靠摘要也应在结果里竞争
    const pool = partitionByTags(entries, query.tokens, 2);
    assert.ok(pool !== null);
    assert.ok(pool.entries.some(item => item.id === 'm-outside') === false);
    const all = recallFromIndex(entries, query, NOW, decay, resolveConfig({}));
    assert.ok(all.some(item => item.id === 'm-outside'), '全库候选里应包含摘要命中的分区外条目');
    const partitioned = recallWithPartitions(entries, query, NOW, decay, resolveConfig({}), { minPartition: 2 });
    assert.ok(partitioned.partitions !== null);
    assert.deepEqual(partitioned.results.map(item => item.id), all.map(item => item.id));
    assert.ok(partitioned.results.some(item => item.id === 'm-outside'), '分区只作提示，不得丢分区外候选');
});
