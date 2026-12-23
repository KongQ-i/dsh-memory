/**
 * 方案 B 排序回归（task-9）：
 * - B2：全库 IDF 加权标签/摘要覆盖率、通用词不能独自过线、高区分度单词摘要命中可过线；
 * - 短语 exact：多词/连字符/下划线/空格标签 exact，低强度靠 exact_floor 入选；
 * - 当前消息与近轮历史分级：当前主导、历史在“继续”类承接时兜底、新话题无命中不回退旧话题；
 * - B3：不分区硬截断；B6：时间软因子，资格只在时间系数前判一次；
 * - MMR：只对已合格集合、先相关性后多样性，IDF 感知相似度，惰性前缀、确定性、不修改入参；
 * - 兼容：rankRecallByTokens / recallFromIndex / recallWithPartitions 与统一入口同源；
 * - 小库、短查询、空输入、配置项有效性与 1800 条长查询性能。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import {
  rankRecall,
  selectRecall,
  iterateSelectRecall,
  rankRecallByTokens,
  DEFAULT_DIVERSITY_POOL,
} from '../dist/core/ranking.js';
import { diversifyRecall } from '../dist/core/retrieval.js';
import { recallFromIndex, recallWithPartitions } from '../dist/core/recall.js';
import { tokenize } from '../dist/core/tokenize.js';
import { createDecayPolicy } from '../dist/core/decay.js';
import { resolveConfig } from '../dist/config.js';
import { rankRecall as publicRankRecall } from '../dist/index.js';

const NOW = '2026-12-17T06:14:43.000Z';
const NOW_MS = Date.parse(NOW);
const CFG = resolveConfig({});
const DECAY = createDecayPolicy(CFG);
const STUB = (strength) => ({ evaluate: () => ({ strength, effectiveAgeHours: 0, clamped: false }) });

function hoursAgo(hours) {
  return new Date(NOW_MS - Math.round(hours * 3_600_000)).toISOString();
}

function entry(id, { tags = [], topic = '', summary = '', createdAt = NOW, lastReinforcedAt = NOW, hours = 0, rep = 0, pin = false } = {}) {
  const at = hours > 0 ? hoursAgo(hours) : NOW;
  return {
    id, file: 'facts.md', zone: 'hot', tags, topic: topic || id, summary,
    lastReinforcedAt: hours > 0 ? at : lastReinforcedAt, rep, confidence: '高', pin,
    fadeCandidateAt: null, fadedAt: null, createdAt: createdAt === NOW && hours > 0 ? at : createdAt,
  };
}

function run(entries, query, { config = CFG, decay, now = NOW, text } = {}) {
  const policy = decay ?? createDecayPolicy(config);
  return rankRecall(entries, query, now, policy, config);
}

function select(entries, query, options = {}, config = CFG, decay) {
  return selectRecall(entries, query, NOW, decay ?? createDecayPolicy(config), config, options);
}

function ids(results) {
  return results.map(item => item.id);
}

// ---------------------------------------------------------------------------
// B2：全库 IDF 加权覆盖率 / 短语 exact / 通用词与通用短语不能淹没
// ---------------------------------------------------------------------------
const B2_ENTRIES = [
  entry('r1', { tags: ['记忆插件', '召回机制'], summary: '记忆召回机制使用摘要通道和标签命中打分' }),
  entry('r2', { tags: ['召回', '排序'], summary: '召回排序按标签命中和摘要通道权重计算，门槛看强度' }),
  entry('r3', { tags: ['记忆插件', '摘要通道'], summary: '摘要通道是召回机制的一部分，只在强度高于门槛时计分' }),
  entry('r4', { tags: ['召回规则'], summary: '记忆召回规则要过滤通用词并限制注入条数' }),
  entry('r5', { tags: ['bug修复'], summary: '修复召回排序的 bug，补回归测试' }),
  ...Array.from({ length: 14 }, (_, index) => entry(`g${index}`, {
    tags: index % 2 === 0 ? ['记忆插件'] : ['插件配置'],
    summary: index === 1
      ? '电影清单归档记录，记忆插件配置更新规则'
      : index === 2
        ? '记录咖啡机固件的配置更新方案，按规则归档备份'
        : '日常记录归档与配置更新方案，插件配置备份规则',
  })),
  entry('gx', { tags: ['插件', '记忆'], summary: '跑步训练计划归档，插件配置与记忆更新规则' }),
];

const ORIGINAL_QUERY = '检查记忆插件记忆的召回是否存在BUG，以及召回机制';

test('B2：原问题类自然语言查询由主题相关条目主导，通用词/通用短语不再淹没', () => {
  const results = run(B2_ENTRIES, ORIGINAL_QUERY);
  const relevant = new Set(['r1', 'r2', 'r3', 'r4', 'r5']);
  const top3 = results.slice(0, 3).map(item => item.id);
  assert.ok(top3.every(id => relevant.has(id)), `top3 应全部相关，实际 ${top3.join(',')}`);
  for (const id of ['r1', 'r2', 'r3', 'r4', 'r5'])
    assert.ok(results.some(item => item.id === id), `${id} 应被召回`);
  const generic = results.filter(item => !relevant.has(item.id));
  assert.ok(generic.length <= 2, `只含通用词的条目应 ≤2，实际 ${generic.map(item => item.id).join(',')}`);
  const weakestRelevant = Math.min(...results.filter(item => relevant.has(item.id)).map(item => item.score));
  for (const item of generic)
    assert.ok(item.score < weakestRelevant, `通用条目 ${item.id} 不应压过相关条目`);
  // 召回/机制/bug 这些高区分度词命中应排在最前；Jet Hub/OpenCode 类无关条目不再出现。
  assert.ok(results[0].score > results[results.length - 1].score || results.length === 1);
});

test('B2：只含通用标签/通用摘要的条目不能靠「记忆」「插件」单独过线', () => {
  const noise = [
    entry('noise-tag', { tags: ['记忆插件'], summary: '记录咖啡机固件的配置更新方案，按规则归档备份' }),
    entry('noise-single', { tags: ['记忆'], summary: '插件配置与记忆更新规则归档' }),
    entry('noise-plugin', { tags: ['插件', '配置'], summary: '插件配置归档与更新规则' }),
    entry('target', { tags: ['召回机制'], summary: '召回是否存在 bug 与机制排查' }),
  ];
  const results = run(noise, '检查记忆插件记忆的召回是否存在BUG，以及召回机制');
  assert.deepEqual(ids(results).filter(id => id === 'target'), ['target']);
  assert.ok(!ids(results).includes('noise-tag'));
  assert.ok(!ids(results).includes('noise-plugin'));
  // 查询只有通用词时仍允许召回（短查询/小库可用），不会把候选全清零。
  const generic = run(noise, '记忆');
  assert.ok(generic.length >= 1);
  assert.ok(ids(generic).includes('noise-tag'), '通用词单独成查询时，带该标签的条目仍应命中');
});

test('B2：高区分度单词的摘要命中可以过线，低区分度单词不能独自过线', () => {
  const entries = [
    entry('rare', { tags: ['版本'], summary: '出现极少见的复核术语 zebracorn 需要留意' }),
    ...Array.from({ length: 12 }, (_, index) => entry(`common-${index}`, {
      tags: ['记录'], summary: `第 ${index} 条日常记录与配置更新归档规则`,
    })),
    entry('other', { tags: ['其他'], summary: '无关内容' }),
  ];
  const query = '检查这些记录里有没有 zebracorn 以及其他几个事情需要确认';
  const results = run(entries, query);
  assert.deepEqual(ids(results), ['rare']);
  assert.equal(results[0].match, 'summary');
  assert.ok(results[0].score >= CFG.recall_threshold);
  // 低强度（R < summary_gate_strength）时摘要通道关闭：同一命中不得过线。
  const stale = [{ ...entries[0], lastReinforcedAt: hoursAgo(600) }];
  assert.deepEqual(run(stale, query), []);
});

test('B2：最短的自然查询仍可召回复合标签 exact，摘要-only 不伪造 exact', () => {
  const entries = [
    entry('t1', { tags: ['前端配色', '配色'], summary: '前端配色采用暖金与深灰' }),
    entry('t2', { tags: ['说明'], summary: '提到配色但没有对应标签' }),
  ];
  const exact = run(entries, '配色');
  assert.equal(exact[0].id, 't1');
  assert.equal(exact[0].match, 'exact');
  // 2.6.0 R1：`说明` 属于 WEAK_TERMS/弱指令词，不能单独取得资格；即使条目有同名标签，
  // 仅弱词命中也不得仅凭弱词过线（旧行为「说明」单独查询召回 t2 已按新规则废弃）。
  assert.deepEqual(run(entries, '说明'), []);
  const bySummary = run([entry('s', { tags: ['杂项'], summary: '提到配色但没有对应标签' })], '配色');
  assert.equal(bySummary.length, 1);
  assert.equal(bySummary[0].match, 'summary');
});

// ---------------------------------------------------------------------------
// 短语 exact（B9 与方案 B 的短语通道）
// ---------------------------------------------------------------------------
const EXACT_ENTRIES = [
  entry('x01', { tags: ['dsh-memory'], summary: 'dsh-memory 版本与安装说明' }),
  entry('x02', { tags: ['dsh-memory-legacy'], summary: '旧版 dsh-memory 迁移说明' }),
  entry('x03', { tags: ['memory_recall'], summary: 'memory_recall 只返回候选，不代表已注入' }),
  entry('x04', { tags: ['memory'], summary: 'memory 缓存清理方法' }),
  entry('x05', { tags: ['OpenCode Go'], summary: 'OpenCode Go 的额度显示规则' }),
  entry('x06', { tags: ['OpenCode'], summary: 'OpenCode 客户端窗口设置' }),
  entry('x07', { tags: ['DSH 配置'], summary: 'DSH 配置项说明' }),
  entry('x08', { tags: ['dsh'], summary: 'dsh 命令速查' }),
  entry('x09', { tags: ['dsh-memory', '旧版'], summary: '旧版 dsh-memory 迁移记录', hours: 1500 }),
  entry('x10', { tags: ['摘要'], summary: '摘要通道说明' }),
  entry('x11', { tags: ['摘要通道', '记忆插件'], summary: '摘要通道只在强度高于门槛时计分' }),
  entry('x12', { tags: ['配置'], summary: '配置读取与生效' }),
];

test('短语 exact：多词/连字符/下划线/空格标签命中为 exact，低强度条目靠 exact_floor 入选', () => {
  for (const [query, topId, keyIds, distractors] of [
    ['dsh-memory', 'x01', ['x01', 'x09'], ['x02', 'x08', 'x04']],
    ['memory_recall', 'x03', ['x03'], ['x04']],
    ['OpenCode Go', 'x05', ['x05'], ['x06']],
    ['DSH 配置', 'x07', ['x07'], ['x08', 'x12']],
  ]) {
    const results = run(EXACT_ENTRIES, query);
    assert.equal(results[0].id, topId, `${query} top1`);
    assert.equal(results[0].match, 'exact', `${query} top1 match`);
    const byId = new Map(results.map(item => [item.id, item]));
    for (const id of keyIds) {
      assert.ok(byId.has(id), `${query}: ${id} 应入选`);
      assert.equal(byId.get(id).match, 'exact', `${query}: ${id} 应为 exact`);
    }
    for (const id of distractors) {
      if (byId.has(id))
        assert.ok(byId.get(id).score < results[0].score, `${query}: 干扰项 ${id} 不得压过 ${topId}`);
    }
  }
  // x09 强度约 0.045：加权分远低于门槛，靠 exact_floor 保底入选。
  const low = run(EXACT_ENTRIES, 'dsh-memory').find(item => item.id === 'x09');
  assert.ok(low, '低强度 exact 标签条目必须入选');
  assert.equal(low.match, 'exact');
  assert.ok(low.strength < 0.1);
  assert.ok(Math.abs(low.score - CFG.exact_floor) < 1e-9, `低强度 exact 贴地分应为 exact_floor=2，实际 ${low.score}`);
});

test('短语 exact：词边界正确，Go 不命中 Google，纯数字与短片段不入项', () => {
  const entries = [
    entry('g', { tags: ['tools'], summary: 'Google Cloud 与 debugging bundle 说明' }),
    entry('v', { tags: ['笔记'], summary: '2026-12-14 更新：默认配置已调整' }),
  ];
  assert.deepEqual(run(entries, 'Go'), []);
  assert.deepEqual(run(entries, '2.0'), []);
  assert.deepEqual(run(entries, '修复BUG'), []);
  const version = run(entries, '升级到 2.0 后怎么配置');
  assert.ok(version.every(item => item.id !== 'g'), '数字片段不得命中 debug/bundle');
});

// ---------------------------------------------------------------------------
// 当前消息与历史分级 / 承接 vs 新话题
// ---------------------------------------------------------------------------
const CHAT_ENTRIES = [
  entry('r1', { tags: ['记忆插件', '召回机制'], summary: '记忆召回机制使用摘要通道和标签命中打分' }),
  entry('r2', { tags: ['记忆插件', '摘要通道'], summary: '摘要通道是召回机制的一部分，只在强度高于门槛时计分' }),
  entry('r3', { tags: ['记忆范围'], summary: '记忆范围限定为工作区笔记与偏好约定' }),
  entry('p1', { tags: ['前端配色', '配色'], summary: '前端配色采用暖金与深灰，圆角保持统一' }),
  entry('m1', { tags: ['相关性'], summary: '相关性排序权重与源码路径约定相关' }),
];
const ROLE_HISTORY = [
  { text: '帮我检查记忆插件的召回机制和存储规则', weight: 0.6 },
  { text: '好的，我先读一下相关源码', weight: 0.3 },
];

test('历史分级：只有「继续」时由历史主题兜底，真实用户主题权重高于助手元话', () => {
  assert.deepEqual(run(CHAT_ENTRIES, '继续'), [], '无历史时「继续」不应凭空召回');
  const results = run(CHAT_ENTRIES, { current: '继续', history: ROLE_HISTORY });
  assert.ok(results.length >= 2);
  const top = ids(results);
  assert.ok(['r1', 'r2'].includes(top[0]), `top1 应为历史用户主题，实际 ${top[0]}`);
  for (const id of ['r1', 'r2']) {
    if (top.includes('m1'))
      assert.ok(top.indexOf(id) < top.indexOf('m1'), `${id} 应排在助手元话条目 m1 前`);
  }
  // 纯字符串历史同样可用（默认按位置加权）。
  const plain = run(CHAT_ENTRIES, { current: '继续', history: ['帮我检查记忆插件的召回机制', '好的，我先读一下相关源码'] });
  assert.ok(plain.length >= 1);
  assert.ok(ids(plain).includes('r1'));
  // 承接语气词：继续吧 / 接着做 等也属真实承接。
  assert.ok(run(CHAT_ENTRIES, { current: '继续吧', history: ROLE_HISTORY }).length >= 1);
});

test('历史分级：当前消息能独立召回时旧话题不反客为主；明确新话题查不到时不回退旧话题', () => {
  // 旧历史是记忆插件，当前明确问配色：只返回配色候选，不带回旧话题。
  const switched = run(CHAT_ENTRIES, { current: '帮我看看配色', history: ROLE_HISTORY });
  assert.deepEqual(ids(switched), ['p1']);
  // 旧历史只用于在“已由当前消息过线”的候选内部提序，不会引入只在历史里过线的 p1/r*。
  const mixed = run(CHAT_ENTRIES, {
    current: '记忆范围与相关性排序',
    history: [{ text: '前端配色采用暖金与深灰圆角统一', weight: 0.6 }],
  });
  assert.ok(ids(mixed).includes('r3'));
  assert.ok(!ids(mixed).includes('p1'), '当前能召回时，历史-only 的配色条目不得混入');
  // 明确换了新话题但库里没有命中：不能因为当前无过线项就把旧话题重新注入。
  const freshTopic = '量子纠缠 火星殖民';
  assert.deepEqual(run(CHAT_ENTRIES, { current: freshTopic, history: ROLE_HISTORY }), []);
  assert.deepEqual(run(CHAT_ENTRIES, { current: '继续研究量子纠缠与火星殖民', history: ROLE_HISTORY }), []);
  assert.deepEqual(run(CHAT_ENTRIES, { current: '帮我看看量子纠缠的进展', history: ROLE_HISTORY }), []);
  // 当前就是无历史的未知具体查询 → 空结果。
  assert.deepEqual(run(CHAT_ENTRIES, freshTopic), []);
  // 当前有部分命中（相关性排序）时即使历史是旧主题，也不会回退去只返回旧主题。
  const partial = run(CHAT_ENTRIES, { current: '看看相关性排序', history: ROLE_HISTORY });
  assert.ok(partial.length > 0);
  assert.ok(ids(partial).includes('m1'));
  assert.ok(!ids(partial).includes('p1'));
});

// ---------------------------------------------------------------------------
// B3：不分区硬截断 + 通用词/高频标签不能藏掉摘要命中
// ---------------------------------------------------------------------------
const PARTITION_ENTRIES = [
  entry('pool-a', { tags: ['发布方式'], summary: '采用灰度发布并验证' }),
  entry('pool-b', { tags: ['发布方式'], summary: '发布前检查清单与灰度步骤' }),
  entry('pool-c', { tags: ['发布方式'], summary: '灰度失败时回滚' }),
  entry('outside', { tags: ['排障'], summary: '发布流程的召回机制与回滚约定说明' }),
  entry('unrelated', { tags: ['配色'], summary: '暖金与深灰配色方案' }),
];

test('B3：分区只作提示不截断，分区外的相关摘要条目照常参与竞争且排在前面', () => {
  const query = '发布 召回 机制';
  const results = run(PARTITION_ENTRIES, query);
  assert.ok(ids(results).includes('outside'), '分区外仅摘要命中的相关条目必须入选');
  assert.equal(results[0].id, 'outside');
  assert.ok(!ids(results).includes('unrelated'), '无关条目不得混入');
  // 旧分区口径下 pool=3 条且 pool 有结果；现在 results 必须仍是全库排序，与 recallFromIndex 完全一致。
  const tokens = tokenize(query);
  assert.ok(tokens.length > 0);
  const wrapped = recallWithPartitions(PARTITION_ENTRIES, { tokens, text: query }, NOW, DECAY, CFG);
  assert.ok(wrapped.partitions !== null, '三篇同标签命中仍应给出命中的标签提示');
  assert.deepEqual(ids(wrapped.results), ids(results));
  assert.ok(ids(wrapped.results).includes('outside'));
  const plain = recallFromIndex(PARTITION_ENTRIES, { tokens, text: query }, NOW, DECAY, CFG);
  assert.deepEqual(ids(plain), ids(wrapped.results));
});

// ---------------------------------------------------------------------------
// B6：时间软降分 + 时区
// ---------------------------------------------------------------------------
test('B6：时间因子保持窗内 ×1.25 / 窗外 ×0.85 的软乘数，不硬过滤，乘后跌破门槛仍保留', () => {
  const inside = entry('inside', { tags: ['配色'], summary: '暖金与前缀规范', createdAt: '2026-12-09T08:00:00.000Z' });
  const outside = entry('outside', { tags: ['配色'], summary: '暖金与前缀规范', createdAt: '2026-12-01T08:00:00.000Z' });
  const now = '2026-12-10T02:00:00.000Z'; // 上海时间 2026-12-10 10:00
  const decay90 = STUB(0.9);
  const results = rankRecall([inside, outside], '昨天 配色', now, decay90, CFG);
  assert.deepEqual(ids(results), ['inside', 'outside']);
  const i = results.find(item => item.id === 'inside').score;
  const o = results.find(item => item.id === 'outside').score;
  assert.ok(Math.abs(i / o - 1.25 / 0.85) < 1e-9, `窗内外比值应为 1.25/0.85，实际 ${i / o}`);
  // R=0.3 exact：base=3×0.7=2.1 过线；窗外 ×0.85=1.785 < 2 仍保留（自动/工具同一入口）。
  const borderline = entry('border', { tags: ['配色'], summary: '暖金', createdAt: '2026-12-01T08:00:00.000Z' });
  const soft = rankRecall([borderline], '配色 昨天', now, STUB(0.3), CFG);
  assert.equal(soft.length, 1);
  assert.ok(Math.abs(soft[0].score - 3 * 0.7 * 0.85) < 1e-9, `窗外分应为 1.785，实际 ${soft[0].score}`);
  assert.ok(soft[0].score < CFG.recall_threshold);
  assert.equal(selectRecall([borderline], '配色 昨天', now, STUB(0.3), CFG).length, 1);
  // 兼容 tokens 入口与文本入口同一分数口径（不按乘后分二次过滤）。
  const legacy = recallFromIndex([borderline], { tokens: ['配色', '昨天'] }, now, STUB(0.3), CFG);
  assert.equal(legacy.length, 1);
  assert.ok(Math.abs(legacy[0].score - soft[0].score) < 1e-9);
});

test('B6：时间窗按 display_timezone 的日界计算，不看宿主本地时区', () => {
  const now = '2026-12-17T18:00:00.000Z'; // 上海已是 12-18 02:00，UTC 仍是 12-17
  const item = entry('m', { tags: ['配色'], summary: '暖金与深灰', createdAt: '2026-12-17T10:00:00.000Z' });
  const utc = rankRecall([item], '今天 配色', now, STUB(0.9), resolveConfig({ display_timezone: 'UTC' }));
  const shanghai = rankRecall([item], '今天 配色', now, STUB(0.9), resolveConfig({ display_timezone: 'Asia/Shanghai' }));
  assert.equal(utc.length, 1);
  assert.equal(shanghai.length, 1);
  const base = 3 * (0.4 + 0.9);
  assert.ok(Math.abs(utc[0].score - base * 1.25) < 1e-9, 'UTC 当天应在窗内');
  assert.ok(Math.abs(shanghai[0].score - base * 0.85) < 1e-9, '上海已过零点，该时间应在窗外');
});

// ---------------------------------------------------------------------------
// MMR：先相关性后多样性；IDF 感知相似度；惰性前缀
// ---------------------------------------------------------------------------
test('retrieval：diversifyRecall 默认 uniform 行为不变；weighting=idf 让通用标签不再拆散高相关条目', () => {
  const recall = (id, tags, score) => ({ id, topic: '', summary: '', tags, strength: 1, match: 'exact', score });
  const common = ['通用甲', '通用乙', '通用丙', '通用丁', '通用戊', '通用己', '通用庚', '通用辛'];
  const filler = ['填充一', '填充二', '填充三', '填充四', '填充五', '填充六'];
  const pool = [
    recall('a', [...common, '罕见X'], 10),
    recall('b', [...common, '罕见Y'], 8),
    recall('c', [...common, ...filler], 7),
    recall('d', [...filler, '独有丁'], 1),
    recall('e', [...filler, '独有戊'], 1),
  ];
  // 等权 Dice 下 b 与 a 共享 8 个通用标签、相似度高，被 λ 推到 c 后面；
  // IDF 加权后这 8 个通用标签权重很低，b 不再被误推，保持更高的相关性名次。
  assert.deepEqual(ids(diversifyRecall(pool, { lambda: 0.35 })), ['a', 'c', 'b', 'd', 'e']);
  assert.deepEqual(ids(diversifyRecall(pool, { lambda: 0.35, weighting: 'idf' })), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(ids(diversifyRecall(pool, { lambda: 0.35, weighting: 'uniform' })), ['a', 'c', 'b', 'd', 'e']);
  // λ=0 两种加权都退化为纯相关度顺序。
  assert.deepEqual(ids(diversifyRecall(pool, { lambda: 0, weighting: 'idf' })), ['a', 'b', 'c', 'd', 'e']);
  // 不修改输入顺序。
  assert.deepEqual(pool.map(item => item.id), ['a', 'b', 'c', 'd', 'e']);
});

test('selectRecall：只在已合格集合内做多样性，结果集合等于 rankRecall；λ=0 / poolSize=0 回到纯相关性', () => {
  const relevant = run(B2_ENTRIES, ORIGINAL_QUERY);
  const selected = select(B2_ENTRIES, ORIGINAL_QUERY);
  assert.deepEqual([...ids(selected)].sort(), [...ids(relevant)].sort(), 'MMR 不得增删候选');
  assert.deepEqual(ids(select(B2_ENTRIES, ORIGINAL_QUERY, { lambda: 0 })), ids(relevant));
  assert.deepEqual(ids(select(B2_ENTRIES, ORIGINAL_QUERY, { poolSize: 0 })), ids(relevant));
  // 噪音条目即便与高相关条目毫不相似，也不会因为多样性被抬进合格集合。
  const noise = entry('noise-far', { tags: ['无关'], summary: '毫不相似的日常记录与归档条目' });
  const withNoise = [...B2_ENTRIES, noise];
  assert.ok(!ids(select(withNoise, ORIGINAL_QUERY)).includes('noise-far'));
  // 预算只要前缀：limit 与惰性迭代器同前缀。
  for (const limit of [1, 2, 3]) {
    const full = select(B2_ENTRIES, ORIGINAL_QUERY);
    const prefix = select(B2_ENTRIES, ORIGINAL_QUERY, { limit });
    assert.deepEqual(ids(prefix), ids(full).slice(0, limit));
    const lazy = [];
    for (const item of iterateSelectRecall(B2_ENTRIES, ORIGINAL_QUERY, NOW, DECAY, CFG, { limit }))
      lazy.push(item.id);
    assert.deepEqual(lazy, ids(full).slice(0, limit));
  }
  assert.deepEqual(select(B2_ENTRIES, ORIGINAL_QUERY, { limit: 0 }), []);
  assert.deepEqual(select(B2_ENTRIES, ORIGINAL_QUERY, { limit: -3 }), []);
  assert.deepEqual(select(B2_ENTRIES, ORIGINAL_QUERY, { limit: NaN }), []);
  assert.ok(DEFAULT_DIVERSITY_POOL >= 120);
});

// ---------------------------------------------------------------------------
// 兼容入口 / 确定性 / 配置 / 小库 / 性能
// ---------------------------------------------------------------------------
test('兼容：rankRecallByTokens 与文本入口同源同分；recallFromIndex 传 text 时给短语 exact', () => {
  const tokens = tokenize('OpenCode Go');
  const byTokens = rankRecallByTokens(EXACT_ENTRIES, tokens, NOW, DECAY, CFG, { text: 'OpenCode Go' });
  const byText = run(EXACT_ENTRIES, 'OpenCode Go');
  assert.deepEqual(ids(byTokens), ids(byText));
  for (let index = 0; index < byText.length; index += 1) {
    assert.ok(Math.abs(byTokens[index].score - byText[index].score) < 1e-9);
    assert.equal(byTokens[index].match, byText[index].match);
  }
  const viaRecall = recallFromIndex(EXACT_ENTRIES, { tokens, text: 'OpenCode Go' }, NOW, DECAY, CFG);
  assert.deepEqual(ids(viaRecall), ids(byText));
  assert.equal(viaRecall[0].id, 'x05');
  assert.equal(viaRecall[0].match, 'exact');
  // 旧式只给 tokenize 产出的 tokens（WeakMap 保留原文）：时间提示仍按原文生效。
  const old = [
    entry('old', { tags: ['配色'], summary: '暖金', createdAt: '2026-12-01T08:00:00.000Z' }),
    entry('new', { tags: ['配色'], summary: '暖金', createdAt: '2026-12-09T08:00:00.000Z' }),
  ];
  const viaTokensOnly = recallFromIndex(old, { tokens: tokenize('昨天 配色') }, '2026-12-10T02:00:00.000Z', STUB(0.9), CFG);
  assert.deepEqual(ids(viaTokensOnly), ['new', 'old']);
  assert.ok(Math.abs(viaTokensOnly[0].score / viaTokensOnly[1].score - 1.25 / 0.85) < 1e-9);
  // 对外公共导出同样可用。
  assert.deepEqual(ids(publicRankRecall(B2_ENTRIES, ORIGINAL_QUERY, NOW, DECAY, CFG)), ids(run(B2_ENTRIES, ORIGINAL_QUERY)));
});

test('确定性、返回形状与不修改入参；空输入/停止词/无命中返回空', () => {
  const entriesSnapshot = JSON.stringify(B2_ENTRIES);
  const query = { current: '检查记忆插件记忆的召回是否存在BUG', history: [{ text: '以及召回机制', weight: 0.4 }] };
  const querySnapshot = JSON.stringify(query);
  const first = rankRecall(B2_ENTRIES, query, NOW, DECAY, CFG);
  const second = rankRecall(B2_ENTRIES, query, NOW, DECAY, CFG);
  assert.deepEqual(first, second);
  assert.deepEqual(select(B2_ENTRIES, query), select(B2_ENTRIES, query));
  assert.equal(JSON.stringify(B2_ENTRIES), entriesSnapshot, '不得修改 entries');
  assert.equal(JSON.stringify(query), querySnapshot, '不得修改 query');
  for (const item of first) {
    assert.deepEqual(Object.keys(item).sort(), ['id', 'match', 'score', 'strength', 'summary', 'tags', 'topic']);
    assert.ok(Number.isFinite(item.score) && item.score >= 0);
    assert.ok(Number.isFinite(item.strength) && item.strength >= 0 && item.strength <= 1);
    assert.ok(['exact', 'prefix', 'assoc', 'summary'].includes(item.match));
  }
  for (let index = 1; index < first.length; index += 1) {
    const prev = first[index - 1];
    const cur = first[index];
    assert.ok(prev.score > cur.score || (prev.score === cur.score && prev.id.localeCompare(cur.id) <= 0), '必须按 score 降序、id 升序');
  }
  assert.deepEqual(run([], ORIGINAL_QUERY), []);
  assert.deepEqual(run(B2_ENTRIES, ''), []);
  assert.deepEqual(run(B2_ENTRIES, '   '), []);
  assert.deepEqual(run(B2_ENTRIES, { current: [], history: [] }), []);
  assert.deepEqual(run(B2_ENTRIES, '的 了 吗 呢 以及 是否 存在 the a of'), []);
  assert.deepEqual(run(B2_ENTRIES, '量子纠缠 火星殖民'), []);
  assert.deepEqual(select([], ORIGINAL_QUERY), []);
});

test('配置项有效：recall_threshold / summary_gate_strength / exact_floor / summary_per_word / tag_prefix', () => {
  const summaryDoc = [entry('sy', { tags: ['杂项'], summary: '每周三灰度发布流程与回滚步骤说明' })];
  const query = '灰度 发布 回滚';
  const strict = run(summaryDoc, query, { config: resolveConfig({ recall_threshold: 2 }) });
  assert.equal(strict.length, 1);
  assert.equal(strict[0].match, 'summary');
  assert.equal(run(summaryDoc, query, { config: resolveConfig({ recall_threshold: 100 }) }).length, 0);
  // summary_per_word = 0 关闭摘要权重
  assert.equal(run(summaryDoc, query, { config: resolveConfig({ summary_per_word: 0 }) }).length, 0);
  // 摘要门槛：R=0.7 默认（0.8）关闭摘要，放宽到 0.6 后允许
  const stale = [entry('st', { tags: ['杂项'], summary: '每周三灰度发布流程与回滚步骤说明' })];
  assert.equal(run(stale, query, { decay: STUB(0.7) }).length, 0);
  assert.equal(run(stale, query, { decay: STUB(0.7), config: resolveConfig({ summary_gate_strength: 0.6 }) }).length, 1);
  // exact_floor：低强度 exact 标签条目；floor=0 时加权分不够则落选
  const low = [entry('low', { tags: ['发布流程'], summary: '发布流程说明' })];
  const floorOn = run(low, '发布流程', { decay: STUB(0.05) });
  assert.equal(floorOn.length, 1);
  assert.ok(Math.abs(floorOn[0].score - 2) < 1e-9);
  const floorOff = run(low, '发布流程', { decay: STUB(0.05), config: resolveConfig({ exact_floor: 0 }) });
  assert.equal(floorOff.length, 0);
  // tag_prefix 降权后前缀命中分数下降（exact 不受影响）
  const prefixEntries = [entry('p', { tags: ['发布方式'], summary: '灰度发布说明' }), entry('u', { tags: ['其他'], summary: '无关条目' })];
  const normal = run([prefixEntries[0]], '发布', { decay: STUB(0.9) })[0].score;
  const weakPrefix = run([prefixEntries[0]], '发布', { decay: STUB(0.9), config: resolveConfig({ tag_prefix: 0.5 }) })[0].score;
  assert.ok(weakPrefix < normal, '降低 tag_prefix 应降低前缀命中分数');
});

test('小库与短查询：单条/多条共享通用标签不塌陷（IDF 平滑、无 NaN/Infinity）', () => {
  const single = [entry('s1', { tags: ['摘要通道'], summary: '摘要通道是召回机制的一部分' })];
  const exact = run(single, '摘要通道');
  assert.deepEqual(ids(exact), ['s1']);
  assert.equal(exact[0].match, 'exact');
  const summaryOnly = run(single, '召回机制');
  assert.deepEqual(ids(summaryOnly), ['s1']);
  assert.equal(summaryOnly[0].match, 'summary');
  assert.ok(Number.isFinite(summaryOnly[0].score) && summaryOnly[0].score >= 2);
  assert.deepEqual(run(single, '量子纠缠'), []);
  const two = [
    entry('a', { tags: ['发布流程'], summary: '周五灰度发布' }),
    entry('b', { tags: ['记忆范围'], summary: '记忆只存本地目录' }),
  ];
  assert.deepEqual(ids(run(two, '发布流程')), ['a']);
  assert.deepEqual(ids(run(two, '记忆范围')), ['b']);
  assert.deepEqual(ids(run(two, '记忆')), ['b']);
  assert.deepEqual(run(two, '不存在'), []);
  const three = [
    entry('s3a', { tags: ['记忆插件'], summary: '摘要通道用于召回机制打分' }),
    entry('s3b', { tags: ['记忆插件'], summary: '发布流程先灰度验证再全量' }),
    entry('s3c', { tags: ['记忆插件'], summary: '回复流程先给结论再列依据' }),
  ];
  assert.deepEqual(ids(run(three, '摘要通道')), ['s3a']);
  assert.deepEqual(ids(run(three, '发布流程')), ['s3b']);
  assert.deepEqual(ids(run(three, '回复流程')), ['s3c']);
  const shared = run(three, '记忆 插件');
  assert.deepEqual([...ids(shared)].sort(), ['s3a', 's3b', 's3c']);
  for (const item of shared)
    assert.ok(Number.isFinite(item.score) && item.score > 0);
});

test('性能（宽松）：1800 条库 + 长查询 + 多段历史，排序与有界 MMR 可用且确定性', () => {
  const base = ['记忆插件', '摘要通道', '发布流程', '配色', '归档', '配置'];
  const entries = Array.from({ length: 1800 }, (_, index) => entry(`m-${index}`, {
    tags: [base[index % base.length], `主题${index % 37}`],
    summary: `第 ${index} 条记录：${base[(index * 3) % base.length]} 与 ${base[(index * 5 + 1) % base.length]} 的规则说明，涉及召回机制、摘要通道和 bug 修复`,
  }));
  const longQuery = '检查记忆插件记忆的召回是否存在BUG，以及召回机制。'.repeat(80); // 约 2000+ 字符
  const history = [
    { text: '帮我回顾摘要通道与标签命中的排序规则和门槛强度'.repeat(20), weight: 0.6 },
    { text: '我已经整理了发布流程与配置更新的说明'.repeat(20), weight: 0.3 },
  ];
  const started = performance.now();
  const results = selectRecall(entries, { current: longQuery, history }, NOW, DECAY, CFG);
  const elapsed = performance.now() - started;
  assert.ok(results.length > 0);
  assert.ok(results.length <= entries.length);
  assert.ok(elapsed < 6000, `1800 条长查询排序耗时 ${elapsed.toFixed(0)}ms 应保持可用（上限 6000ms）`);
  assert.equal(new Set(ids(results)).size, results.length, '不应重复产出条目');
  for (const item of results.slice(0, 50))
    assert.ok(Number.isFinite(item.score) && item.score >= 0);
  const again = selectRecall(entries, { current: longQuery, history }, NOW, DECAY, CFG);
  assert.deepEqual(ids(again), ids(results));
  // 默认多样性只在相关性前 120 条内重排，后续候选按相关性顺序追加且不被丢弃。
  const ranked = rankRecall(entries, { current: longQuery, history }, NOW, DECAY, CFG);
  assert.equal(results.length, ranked.length);
  if (ranked.length > DEFAULT_DIVERSITY_POOL) {
    assert.deepEqual(ids(results).slice(DEFAULT_DIVERSITY_POOL), ids(ranked).slice(DEFAULT_DIVERSITY_POOL));
  }
});
