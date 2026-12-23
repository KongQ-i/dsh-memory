/**
 * dsh-memory 2.6.0 召回核心回归（R1–R9）。
 *
 * 覆盖：
 * - R1 实词资格：弱词/承接词不能单独过线，有实词命中时只作有限排序贡献；
 * - R2 保守分层续聊：26 种承接表达回退历史主题、纯承接被无关弱词摘要干扰的反例、
 *   具体新主题只查当前不回退历史；真实混合查询「检查记忆的召回机制」正常召回；
 * - R3 摘要中英紧邻：按文字种类拆词、bug 不命中 debugging、中英紧邻与空格同分同序；
 * - R4 短语 exact 真实边界：更长标识符不让短标签拿 exact/exact_floor，CJK 紧邻仍 exact；
 * - R5 rankRecallByTokens 保留 tokenizeSource 原文，手动拷贝 tokens 安全降级；
 * - R6 多时间窗真实并集（空档日不享窗内加权）与「最近0天」当天窗口；
 * - R7 摘要槽位随 summary_cap / summary_per_word 动态计算；
 * - R8 历史提分后的 match 归因跟随实际贡献通道，分数不变；
 * - R9 C++/C#/F#/R 等符号/单字母标签显式 exact 召回且不泛化污染普通查询。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyContinuation,
  isContinuationOnly,
  rankRecall,
  rankRecallByTokens,
  rankRecallDetails,
} from '../dist/core/ranking.js';
import { tokenize, tokenizeSource } from '../dist/core/tokenize.js';
import { countSummaryWordHits, matchTags, parseTimeHint, splitSummaryWords } from '../dist/core/text-match.js';
import { createDecayPolicy } from '../dist/core/decay.js';
import { resolveConfig } from '../dist/config.js';

const NOW = '2026-12-21T15:15:00.000Z';
const NOW_MS = Date.parse(NOW);
const CFG = resolveConfig({});
const DECAY = createDecayPolicy(CFG);
const STUB = strength => ({ evaluate: () => ({ strength, effectiveAgeHours: 0, clamped: false }) });

function entry(id, { tags = [], topic = id, summary = '', createdAt = NOW, hours = 0, rep = 0, pin = false } = {}) {
  return {
    id, file: 'facts.md', zone: 'hot', tags, topic, summary,
    lastReinforcedAt: hours > 0 ? new Date(NOW_MS - hours * 3_600_000).toISOString() : NOW,
    rep, confidence: '高', pin, fadeCandidateAt: null, fadedAt: null, createdAt,
  };
}

function ids(results) {
  return results.map(item => item.id);
}

const CONTINUATION_EXPRESSIONS = [
  '继续', '继续吧', '继续推进', '继续做', '接着做', '下一步', '开始', '好的', '再来',
  '继续处理', '按计划推进', '请继续', '你继续', '继续，谢谢', 'continue', 'go on',
  '继续排查', '继续修复', '继续看', '继续查', '继续优化一下', '继续研究', '接着改',
  '继续之前的工作', '继续排查这个问题', '帮我继续看看',
];

// ---------------------------------------------------------------------------
// R1 + R2：实词资格与保守分层续聊
// ---------------------------------------------------------------------------
test('R1/R2：纯承接优先返回历史合格候选，弱词单独查询/仅弱词命中历史都不得过线', () => {
  const docs = [
    entry('weak-continue', { tags: ['继续学习'], summary: '学习计划归档' }),
    entry('weak-check', { tags: ['检查清单'], summary: '检查清单归档' }),
    entry('topic', { tags: ['前端配色'], summary: '偏好低饱和沉静色，讨厌高饱和大圆角' }),
  ];
  const history = [{ text: '上次说的是前端配色，偏好低饱和沉静色', weight: 0.6 }];

  // 无关摘要正好含「继续/检查」：只靠弱词命中的条目当前查询一律不合格。
  assert.deepEqual(rankRecall(docs, '继续', NOW, DECAY, CFG), []);
  assert.deepEqual(rankRecall(docs, '检查', NOW, DECAY, CFG), []);
  assert.deepEqual(rankRecall(docs, '继续检查', NOW, DECAY, CFG), []);

  // 纯承接 + 历史有合格候选：只返回历史主题，当前弱词偶然命中不得截胡。
  const resumed = rankRecall(docs, { current: '继续', history }, NOW, DECAY, CFG);
  assert.deepEqual(ids(resumed), ['topic']);
  const resumedCheck = rankRecall(docs, { current: '检查', history }, NOW, DECAY, CFG);
  assert.deepEqual(ids(resumedCheck), ['topic']);
  assert.ok(!ids(resumedCheck).includes('weak-check'));

  // 历史权重照常计分：权重减半时同一候选得分同比减半。
  const half = rankRecall(docs, { current: '继续', history: [{ text: history[0].text, weight: 0.3 }] }, NOW, DECAY, CFG);
  assert.deepEqual(ids(half), ['topic']);
  assert.ok(Math.abs(half[0].score * 2 - resumed[0].score) < 1e-9);

  // 历史只有弱词命中（「继续 检查」全是承接/弱词）→ 没有合格候选，返回空。
  assert.deepEqual(rankRecall(docs, { current: '继续', history: [{ text: '继续 检查', weight: 0.6 }] }, NOW, DECAY, CFG), []);

  // 当前有实词命中时，只有弱词命中的条目仍不得借强词“同权覆盖率”过线。
  const mixed = rankRecall(docs, '检查 前端', NOW, DECAY, CFG);
  assert.deepEqual(ids(mixed), ['topic']);
  assert.ok(!ids(mixed).includes('weak-check'));
});

test('R2：26 种承接表达在单主题合成库都回退历史主题，不返回弱词干扰条目', () => {
  const docs = [
    entry('weak-match', { tags: ['继续学习'], summary: '学习计划归档，继续记录' }),
    entry('weak-check', { tags: ['检查清单'], summary: '检查清单归档' }),
    entry('topic', { tags: ['前端配色'], summary: '偏好低饱和沉静色，讨厌高饱和大圆角' }),
  ];
  const history = [{ text: '继续上次的前端配色调整，偏好低饱和沉静色', weight: 0.6 }];
  assert.equal(CONTINUATION_EXPRESSIONS.length, 26);
  for (const expression of CONTINUATION_EXPRESSIONS) {
    const classified = classifyContinuation([expression]);
    assert.equal(classified.kind, 'continuation', `应判为纯承接：${expression}`);
    assert.equal(classified.residue, '', `纯承接 residue 应为空：${expression}`);
    assert.equal(isContinuationOnly([expression]), true, `isContinuationOnly：${expression}`);
    const results = rankRecall(docs, { current: expression, history }, NOW, DECAY, CFG);
    assert.ok(results.length > 0, `应返回历史主题：${expression}`);
    assert.ok(results.every(item => item.id === 'topic'), `只能返回历史主题候选：${expression} → ${ids(results).join(',')}`);
    // 纯承接本身不拿当前弱词凑数。
    assert.deepEqual(rankRecall(docs, expression, NOW, DECAY, CFG), [], `无历史应为空：${expression}`);
  }
});

test('R2：具体新主题只查当前、当前无合格就为空，绝不回退旧话题；混合实词查询正常召回', () => {
  const docs = [
    entry('old-topic', { tags: ['前端配色'], summary: '偏好低饱和沉静色，讨厌高饱和大圆角' }),
    entry('pay', { tags: ['支付回调', '丢单'], summary: '支付回调丢单排查：核对幂等键与重试' }),
    entry('memory', { tags: ['召回机制'], summary: '记忆的召回机制使用摘要通道与标签命中打分，可检查是否存在 bug' }),
  ];
  const history = [{ text: '前端配色偏好低饱和沉静色，避免高饱和大圆角', weight: 0.6 }];

  // 开头是「继续」但带具体新主题：即使库里查不到也不回退旧话题。
  assert.equal(classifyContinuation(['继续研究量子纠缠与火星殖民']).kind, 'topical');
  assert.equal(classifyContinuation(['继续排查支付回调丢单']).kind, 'topical');
  assert.deepEqual(rankRecall(docs, { current: '继续研究量子纠缠与火星殖民', history }, NOW, DECAY, CFG), []);
  assert.deepEqual(rankRecall(docs, { current: '继续排查物流配送延误', history }, NOW, DECAY, CFG), []);

  // 新主题在库里有命中：只返回当前合格候选，旧历史相关条目不得混入。
  const payResults = rankRecall(docs, { current: '继续排查支付回调丢单', history }, NOW, DECAY, CFG);
  assert.deepEqual(ids(payResults), ['pay']);
  assert.equal(payResults[0].match, 'exact');

  // 带具体内容的「检查记忆的召回机制」是正常当前查询，不是纯承接。
  assert.equal(classifyContinuation(['检查记忆的召回机制']).kind, 'topical');
  const mixed = rankRecall(docs, { current: '检查记忆的召回机制', history }, NOW, DECAY, CFG);
  assert.ok(ids(mixed).includes('memory'));
  assert.ok(!ids(mixed).includes('old-topic'));
  assert.ok(!ids(mixed).includes('pay'));
});

// ---------------------------------------------------------------------------
// R3：摘要中英紧邻
// ---------------------------------------------------------------------------
test('R3：摘要按文字种类拆词，bug/修复bug 命中中英紧邻、不命中 debugging，紧邻与空格同分同序', () => {
  const docs = [
    entry('adjacent', { tags: ['记录'], summary: '今天修复bug后重新发布' }),
    entry('spaced', { tags: ['记录'], summary: '今天修复 bug 后重新发布' }),
    entry('debug', { tags: ['记录'], summary: 'debugging 发布说明' }),
  ];
  assert.deepEqual(splitSummaryWords('今天修复bug后重新发布'), ['bug']);
  assert.deepEqual(splitSummaryWords('已安装dsh-memory插件并启用召回'), ['dsh', 'memory']);
  for (const query of ['bug', '修复bug', 'bug修复']) {
    const results = rankRecall(docs, query, NOW, STUB(0.9), CFG);
    assert.deepEqual(ids(results).sort(), ['adjacent', 'spaced'], `${query} 应命中紧邻与空格两条，不命中 debugging`);
    const adjacent = results.find(item => item.id === 'adjacent');
    const spaced = results.find(item => item.id === 'spaced');
    assert.equal(adjacent.match, 'summary');
    assert.equal(spaced.match, 'summary');
    assert.ok(Math.abs(adjacent.score - spaced.score) < 1e-12, `${query} 紧邻与空格应同分`);
    assert.ok(Math.abs(adjacent.score - 2.6) < 1e-9, `${query} 摘要分应为 2.6，实际 ${adjacent.score}`);
  }
  // 与 countSummaryWordHits 同源：紧邻写法命中数一致。
  assert.equal(countSummaryWordHits(docs[0].summary, tokenize('修复bug')), 2);
  assert.equal(countSummaryWordHits(docs[0].summary, tokenize('bug')), 1);
  assert.equal(countSummaryWordHits(docs[2].summary, tokenize('bug')), 0);

  const dshDocs = [
    entry('embedded', { tags: ['记录'], summary: '已安装dsh-memory插件并启用召回' }),
    entry('free', { tags: ['记录'], summary: '已安装 dsh-memory 插件并启用召回' }),
  ];
  for (const query of ['dsh', 'memory', 'dsh-memory']) {
    const results = rankRecall(dshDocs, query, NOW, STUB(0.9), CFG);
    assert.deepEqual(ids(results).sort(), ['embedded', 'free'], `${query} 中英紧邻应可召回`);
    const embedded = results.find(item => item.id === 'embedded');
    const free = results.find(item => item.id === 'free');
    assert.equal(embedded.match, 'summary');
    assert.equal(free.match, 'summary');
    assert.ok(Math.abs(embedded.score - free.score) < 1e-12, `${query} 紧邻与空格应同分`);
  }
});

// ---------------------------------------------------------------------------
// R4：短语 exact 真实边界
// ---------------------------------------------------------------------------
test('R4：更长标识符不让短标签拿 exact/exact_floor；独立短语与 CJK 紧邻仍 exact，前缀规则保留', () => {
  const longer = [
    ['dsh-memory', 'dsh-memory-legacy 怎么迁移', 'prefix'],
    ['memory_recall', 'memory_recall_v2 的用法', 'prefix'],
    ['OpenCode Go', 'OpenCode GoPro 额度', 'prefix'],
    ['dsh-memory', 'xdsh-memory', null],
    ['dsh-memory', 'dsh-memoryx 的说明', 'prefix'],
  ];
  for (const [tag, query, expectedMatch] of longer) {
    const docs = [entry('x', { tags: [tag], summary: '说明文本' })];
    const results = rankRecall(docs, query, NOW, STUB(0.9), CFG);
    if (expectedMatch === null) {
      assert.deepEqual(results, [], `${tag} :: ${query} 不应命中`);
      continue;
    }
    assert.equal(results.length, 1, `${tag} :: ${query} 应仍可按前缀命中或为空`);
    assert.notEqual(results[0].match, 'exact', `${tag} :: ${query} 不得拿 exact`);
    assert.equal(results[0].match, expectedMatch, `${tag} :: ${query} 通道应为 ${expectedMatch}`);
    assert.ok(results[0].score > CFG.exact_floor + 1e-9, `${tag} :: ${query} 不得拿 exact_floor 保底`);
  }
  // 低强度下短标签不应靠 exact_floor 保底入选（旧行为会白拿 floor=2）。
  const low = [entry('x', { tags: ['dsh-memory'], summary: '基础版本说明' })];
  assert.deepEqual(rankRecall(low, 'dsh-memory-legacy 怎么迁移', NOW, STUB(0.05), CFG), []);
  assert.deepEqual(rankRecall(low, 'xdsh-memory', NOW, STUB(0.05), CFG), []);

  // 独立短语、CJK 紧邻仍 exact。
  for (const [tag, query] of [
    ['dsh-memory', 'dsh-memory'],
    ['dsh-memory', '请检查 dsh-memory 配置'],
    ['dsh-memory', '用dsh-memory做召回'],
    ['记忆插件', '用记忆插件做召回'],
  ]) {
    const results = rankRecall([entry('x', { tags: [tag], summary: '说明文本' })], query, NOW, STUB(0.9), CFG);
    assert.equal(results.length, 1, `${tag} :: ${query} 应命中`);
    assert.equal(results[0].match, 'exact', `${tag} :: ${query} 应为 exact`);
  }
  assert.equal(matchTags(['dsh-memory'], tokenize('xdsh-memory'), 'xdsh-memory'), null);
  assert.equal(matchTags(['dsh-memory'], tokenize('dsh-memory-legacy 怎么迁移'), 'dsh-memory-legacy 怎么迁移'), 'prefix');

  // 普通前缀规则保留：查询是标签前缀 → prefix。
  const prefix = rankRecall([entry('p', { tags: ['发布方式'], summary: '灰度发布' })], '发布', NOW, STUB(0.9), CFG);
  assert.equal(prefix.length, 1);
  assert.equal(prefix[0].match, 'prefix');
});

// ---------------------------------------------------------------------------
// R5：tokenizeSource 原文保留
// ---------------------------------------------------------------------------
test('R5：rankRecallByTokens 保留 tokenizeSource 原文，与文本路径同分同序；手动拷贝 tokens 安全降级', () => {
  const docs = [
    entry('recent', { tags: ['配色'], summary: '暖金与深灰', createdAt: '2026-12-19T00:00:00.000Z' }),
    entry('old', { tags: ['配色'], summary: '暖金与深灰', createdAt: '2026-12-01T00:00:00.000Z' }),
  ];
  const quiet = '最近一周的配色';
  const tokens = tokenize(quiet);
  assert.equal(tokenizeSource(tokens), quiet);
  const textPath = rankRecall(docs, quiet, NOW, STUB(0.9), CFG);
  const tokenPath = rankRecallByTokens(docs, tokens, NOW, STUB(0.9), CFG);
  assert.deepEqual(ids(tokenPath), ids(textPath));
  assert.deepEqual(ids(tokenPath), ['recent', 'old']);
  for (let index = 0; index < textPath.length; index += 1) {
    assert.ok(Math.abs(tokenPath[index].score - textPath[index].score) < 1e-12);
    assert.equal(tokenPath[index].match, textPath[index].match);
  }
  assert.ok(Math.abs(tokenPath[0].score - 4.875) < 1e-9);
  assert.ok(Math.abs(tokenPath[1].score - 3.315) < 1e-9);
  // 调用后 WeakMap 原文未被消费/破坏。
  assert.equal(tokenizeSource(tokens), quiet);

  const phraseDocs = [entry('dm', { tags: ['dsh-memory'], summary: '版本说明' })];
  const phraseText = rankRecall(phraseDocs, 'dsh-memory', NOW, STUB(0.9), CFG);
  const phraseTokens = rankRecallByTokens(phraseDocs, tokenize('dsh-memory'), NOW, STUB(0.9), CFG);
  assert.equal(phraseText[0].match, 'exact');
  assert.equal(phraseTokens[0].match, 'exact');
  assert.ok(Math.abs(phraseTokens[0].score - phraseText[0].score) < 1e-12);

  // 手动 filter/拷贝后的 tokens 没有原文：不报错、安全降级为 tokens-only（不伪造短语 exact/时间因子）。
  const copied = tokens.filter(token => typeof token === 'string');
  assert.equal(tokenizeSource(copied), undefined);
  const manual = rankRecallByTokens(docs, copied, NOW, STUB(0.9), CFG);
  assert.ok(manual.length > 0);
  assert.equal(manual.length, 2);
  assert.ok(Math.abs(manual[0].score - 3.9) < 1e-9);
  assert.ok(Math.abs(manual[1].score - 3.9) < 1e-9);
  const manualPhrase = rankRecallByTokens(phraseDocs, [...tokenize('dsh-memory')], NOW, STUB(0.9), CFG);
  assert.equal(manualPhrase.length, 1);
  assert.equal(manualPhrase[0].match, 'prefix', '无原文时短语 exact 应安全降级为前缀');
});

// ---------------------------------------------------------------------------
// R6：多个不连续时间窗真实并集 / 最近0天
// ---------------------------------------------------------------------------
test('R6：多个不连续时间窗按真实并集（空档日不享窗内加权），最近0天按当天窗口', () => {
  const tz = 'Asia/Shanghai';
  const text = '前天 今天 配色';
  const hint = parseTimeHint(tokenize(text), NOW, tz, text);
  assert.ok(hint !== null);
  assert.equal(hint.label, '前天、今天');
  assert.equal(Array.isArray(hint.windows), true);
  assert.equal(hint.windows.length, 2);
  for (const window of hint.windows) {
    const span = Date.parse(window.until) - Date.parse(window.since);
    assert.ok(span > 0 && span < 86_400_000 + 1, '每个并集窗口都应是实际解析出的单窗，而非首尾包络');
  }

  const beforeYesterday = entry('before-yesterday', { tags: ['配色'], createdAt: '2026-12-18T20:00:00.000Z' }); // 上海 12-19 04:00（前天）
  const gapDay = entry('gap', { tags: ['配色'], createdAt: '2026-12-20T04:00:00.000Z' }); // 上海 12-20 12:00（中间空档）
  const today = entry('today', { tags: ['配色'], createdAt: '2026-12-21T04:00:00.000Z' }); // 上海 12-21 12:00（今天）
  const base = 3 * (0.4 + 0.9);
  const results = rankRecall([beforeYesterday, gapDay, today], text, NOW, STUB(0.9), CFG);
  const scoreOf = id => results.find(item => item.id === id).score;
  assert.ok(Math.abs(scoreOf('before-yesterday') - base * 1.25) < 1e-9);
  assert.ok(Math.abs(scoreOf('today') - base * 1.25) < 1e-9);
  assert.ok(Math.abs(scoreOf('gap') - base * 0.85) < 1e-9, '中间空档日不得享受窗内 ×1.25');

  // 连接词区间仍是连续范围（CJK 连续语义）：上周到今天之间的工作日应按窗内计。
  const rangeText = '上周到今天 配色';
  const range = parseTimeHint(tokenize(rangeText), NOW, tz, rangeText);
  assert.equal(range.label, '上周到今天');
  assert.equal(range.windows, undefined);
  assert.equal(range.since, '2026-12-13T16:00:00.000Z');
  assert.equal(range.until, NOW);
  const midWeek = entry('mid-week', { tags: ['配色'], createdAt: '2026-12-16T04:00:00.000Z' });
  const ranged = rankRecall([midWeek], rangeText, NOW, STUB(0.9), CFG);
  assert.ok(Math.abs(ranged[0].score - base * 1.25) < 1e-9);

  // 最近0天：当天 00:00（Asia/Shanghai）→ now，不再回落成最近 7 天。
  const zeroText = '最近0天 配色';
  const zero = parseTimeHint(tokenize(zeroText), NOW, tz, zeroText);
  assert.ok(zero !== null);
  assert.equal(zero.label, '今天');
  assert.equal(zero.since, '2026-12-20T16:00:00.000Z'); // 上海 2026-12-21 00:00
  assert.equal(zero.until, NOW);
  const zeroTokens = parseTimeHint(['最近', '0', '天'], NOW, tz);
  assert.equal(zeroTokens.label, '今天');
  assert.equal(zeroTokens.since, zero.since);
  assert.equal(zeroTokens.until, zero.until);
  const todayOnly = rankRecall([today, entry('yesterday', { tags: ['配色'], createdAt: '2026-12-20T08:00:00.000Z' })], zeroText, NOW, STUB(0.9), CFG);
  assert.ok(Math.abs(todayOnly.find(item => item.id === 'today').score - base * 1.25) < 1e-9);
  assert.ok(Math.abs(todayOnly.find(item => item.id === 'yesterday').score - base * 0.85) < 1e-9);

  // 既有「最近 N 天/周/月」回归保持。
  assert.equal(parseTimeHint(tokenize('最近30天 配色'), NOW, tz, '最近30天 配色').label, '最近30天');
  assert.equal(parseTimeHint(tokenize('最近一周 配色'), NOW, tz, '最近一周 配色').label, '最近7天');
  assert.equal(parseTimeHint(tokenize('最近一个月 配色'), NOW, tz, '最近一个月 配色').label, '最近30天');
});

// ---------------------------------------------------------------------------
// R7：摘要槽位随配置动态计算
// ---------------------------------------------------------------------------
test('R7：summary_cap / summary_per_word 动态计算摘要槽位，默认分不变且调大 cap 生效', () => {
  const docs = [entry('s', { tags: ['杂项'], summary: '每周三灰度发布流程与回滚步骤说明' })];
  const query = '灰度 发布 回滚';
  const run = overrides => rankRecall(docs, query, NOW, STUB(1), resolveConfig(overrides));
  const def = run({ summary_cap: 2 });
  assert.equal(def.length, 1);
  assert.equal(def[0].match, 'summary');
  assert.ok(Math.abs(def[0].score - 2.8) < 1e-9, `默认 cap=2 分数应保持 2.8，实际 ${def[0].score}`);
  assert.deepEqual(run({}), def, '默认配置与显式 cap=2 完全一致');
  const cap4 = run({ summary_cap: 4 });
  const cap8 = run({ summary_cap: 8 });
  assert.ok(Math.abs(cap4[0].score - 5.6) < 1e-9, `cap=4 应生效到 5.6，实际 ${cap4[0].score}`);
  assert.ok(Math.abs(cap8[0].score - 11.2) < 1e-9, `cap=8 应生效到 11.2，实际 ${cap8[0].score}`);
  // 单独调大 summary_per_word（配合 cap）也按当前配置槽位匹配到 cap 上限。
  const cap8PerWord = run({ summary_cap: 8, summary_per_word: 1.2 });
  assert.ok(Math.abs(cap8PerWord[0].score - 11.2) < 1e-9);
  const cap2PerWord = run({ summary_cap: 2, summary_per_word: 1.2 });
  assert.ok(Math.abs(cap2PerWord[0].score - 2.8) < 1e-9);
  // summary_per_word=0 仍关闭摘要通道。
  assert.deepEqual(run({ summary_per_word: 0 }), []);
});

// ---------------------------------------------------------------------------
// R8：历史提分后的 match 归因
// ---------------------------------------------------------------------------
test('R8：历史 exact 提分主导时 match 归因跟随实际贡献通道，分数/排序不变', () => {
  const docs = [entry('h', { tags: ['灰度发布'], summary: '灰度发布流程与回滚步骤' })];
  const currentOnly = rankRecall(docs, '流程', NOW, STUB(0.9), CFG);
  assert.equal(currentOnly.length, 1);
  assert.equal(currentOnly[0].match, 'summary');
  assert.ok(Math.abs(currentOnly[0].score - 2.6) < 1e-9);

  const query = { current: '流程', history: [{ text: '灰度发布', weight: 0.6 }] };
  const boosted = rankRecall(docs, query, NOW, STUB(0.9), CFG);
  assert.equal(boosted.length, 1);
  assert.equal(boosted[0].match, 'exact', '历史 exact 提分主导时不再沿用当前 summary');
  assert.ok(Math.abs(boosted[0].score - 3.0572975850929995) < 1e-9, `分数应保持不变，实际 ${boosted[0].score}`);

  const details = rankRecallDetails(docs, query, NOW, STUB(0.9), CFG);
  assert.equal(details.length, 1);
  assert.equal(details[0].result.id, boosted[0].id);
  assert.equal(details[0].result.match, 'exact');
  assert.equal(details[0].source, 'history');
  assert.equal(details[0].match, 'exact');
  assert.ok(Math.abs(details[0].currentBase - 2.6) < 1e-9);
  assert.ok(Math.abs(details[0].historyBase - boosted[0].score) < 1e-9);
  assert.ok(Math.abs(details[0].base - boosted[0].score) < 1e-9);
  // 与 rankRecall 同序同分；结果形状不增加字段。
  assert.deepEqual(details.map(item => item.result), [...boosted]);
  assert.deepEqual(Object.keys(boosted[0]).sort(), ['id', 'match', 'score', 'strength', 'summary', 'tags', 'topic']);

  // 当前通道仍更高时，归因保持当前通道。
  const currentWins = rankRecallDetails(docs, { current: '灰度发布', history: [{ text: '流程', weight: 0.3 }] }, NOW, STUB(0.9), CFG);
  assert.equal(currentWins[0].source, 'current');
  assert.equal(currentWins[0].match, 'exact');
});

// ---------------------------------------------------------------------------
// R9：符号/单字母标签的受控显式匹配
// ---------------------------------------------------------------------------
test('R9：C++/C#/F#/R 标签 exact 召回且相互不串扰；单字母碎片不泛化污染普通查询', () => {
  for (const tag of ['C++', 'C#', 'F#', 'R']) {
    const docs = [entry('x', { tags: [tag], summary: '语言说明' })];
    assert.equal(matchTags([tag], tokenize(tag), tag), 'exact');
    const results = rankRecall(docs, tag, NOW, STUB(0.9), CFG);
    assert.deepEqual(ids(results), ['x'], `${tag} 应可召回`);
    assert.equal(results[0].match, 'exact', `${tag} 应为 exact`);
    assert.ok(results[0].score > CFG.exact_floor, `${tag} 应按 exact 标签计分`);
  }

  const docs = [
    entry('cpp', { tags: ['C++'], summary: '系统编程语言' }),
    entry('csharp', { tags: ['C#'], summary: '微软生态语言' }),
    entry('fsharp', { tags: ['F#'], summary: '函数式语言' }),
    entry('r', { tags: ['R'], summary: '统计语言' }),
    entry('c', { tags: ['C'], summary: '基础语言' }),
  ];
  const ranked = query => rankRecall(docs, query, NOW, STUB(0.9), CFG);
  assert.deepEqual(ids(ranked('C++')), ['cpp']);
  assert.equal(ranked('C++')[0].match, 'exact');
  assert.deepEqual(ids(ranked('C#')), ['csharp']);
  assert.equal(ranked('C#')[0].match, 'exact');
  assert.deepEqual(ids(ranked('F#')), ['fsharp']);
  assert.equal(ranked('F#')[0].match, 'exact');
  assert.deepEqual(ids(ranked('R')), ['r']);
  assert.equal(ranked('R')[0].match, 'exact');
  assert.deepEqual(ids(ranked('C')), ['c'], '单字母 C 只命中标签 C，不泛化到 C++/C#');
  assert.deepEqual(ids(ranked('c')), ['c']);

  // CJK 紧邻按词边界生效；更长标识符/普通英文词中的单字母片段不命中。
  assert.deepEqual(ids(ranked('用C++开发')), ['cpp']);
  assert.equal(ranked('用C++开发')[0].match, 'exact');
  assert.deepEqual(ids(ranked('用R做统计')), ['r']);
  assert.deepEqual(ranked('C++17 特性'), []);
  assert.deepEqual(ranked('Rust 教程'), []);
  assert.deepEqual(ranked('recall 订单'), []);

  // 普通原有停用词/短碎片过滤回归保持。
  const plain = [entry('tools', { tags: ['tools'], summary: 'Google Cloud 与 debugging bundle 说明' })];
  assert.deepEqual(rankRecall(plain, 'Go', NOW, STUB(0.9), CFG), []);
  assert.deepEqual(rankRecall(plain, '2.0', NOW, STUB(0.9), CFG), []);
  assert.deepEqual(rankRecall(plain, '修复BUG', NOW, STUB(0.9), CFG), []);
  assert.deepEqual(rankRecall(plain, '的 了 吗 呢 以及 是否 存在 the a of', NOW, STUB(0.9), CFG), []);
});
