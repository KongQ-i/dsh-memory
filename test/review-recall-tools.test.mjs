/**
 * 回归测试：B10 小时强化上限，以及 B13/B6 手工 memory_recall 与共享检索入口对齐。
 *
 * B10（confirmed 不受 rep_per_hour_cap 约束）：
 *   - injected 与 confirmed 同属实际强化，同一 id 同一小时共用 cap；
 *   - 只 confirmed、只 injected、混合、cap=0、非法 cap、跨小时、lastHitAt/strong 聚合；
 *   - 经 planHourlyArchive 的实际归档计划验证 rep 增量。
 *
 * B13/B6（手工 memory_recall 与自动召回共用统一检索入口）：
 *   - 用真实 INDEX 文件调用 createMemoryTools(...).memory_recall.execute；
 *   - 结果与共享排序入口同一查询的合格候选同序同集，统一门槛（时间降分后不二次过滤）；
 *   - 手工只读：调用前后记忆库文件逐字节不变、不写 hits、不改 rep/INDEX；
 *   - 参数边界：空查询抛 TypeError，limit 默认 5 / 上限 20 / 非法回落 5。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { aggregateHits, applyReinforcement } from '../dist/core/reinforcement.js';
import { planHourlyArchive } from '../dist/core/archive.js';
import { resolveConfig } from '../dist/config.js';
import { createDecayPolicy } from '../dist/core/decay.js';
import { selectRecall } from '../dist/core/ranking.js';
import { parseIndexTable, serializeIndexTable } from '../dist/storage/format.js';
import { createMemoryTools, normalizeRecallLimit } from '../dist/plugin/tools.js';
import { createFileRecall } from '../dist/adapters/recall-source.js';

const HOUR = '2026-12-17T06:00:00.000Z';
const NOW = '2026-12-17T07:00:00.000Z';

function makeHit(id, stage = 'injected', minute = 0, overrides = {}) {
  return {
    session: 'session-review',
    id,
    injectedAt: `2026-12-17T06:${String(minute).padStart(2, '0')}:00.000Z`,
    match: 'exact',
    score: 3,
    clue: 'normal',
    stage,
    ...overrides,
  };
}

function makeEntry(overrides = {}) {
  return {
    id: 'm-1',
    file: 'facts.md',
    zone: 'hot',
    tags: ['发布', '部署', '灰度'],
    lastReinforcedAt: '2026-12-17T06:00:00.000Z',
    rep: 0,
    confidence: '高',
    pin: false,
    fadeCandidateAt: null,
    fadedAt: null,
    createdAt: '2026-12-17T06:00:00.000Z',
    topic: '发布方式',
    summary: '每周三灰度发布',
    ...overrides,
  };
}

test('B10·仅 confirmed / used 计入强化并受每小时上限约束；injected 不再自动强化', () => {
  for (const stage of ['confirmed', 'used']) {
    const hits = Array.from({ length: 8 }, (_, minute) => makeHit('m-1', stage, minute));
    const grouped = aggregateHits(hits, HOUR, 3);
    assert.equal(grouped.get('m-1')?.increment, 3, `${stage} 8 条不得超 cap`);
  }
  // 2.6.0「实际用过才强化」：仅 injected 的命中不再计入强化（不涨 rep、不刷新、不复活）。
  const injectedOnly = aggregateHits(Array.from({ length: 8 }, (_, minute) => makeHit('m-1', 'injected', minute)), HOUR, 3);
  assert.equal(injectedOnly.size, 0, 'injected 不计入强化');
  // 显式传 stages 可保留旧口径（离线对照/迁移用），并仍受同一 cap 约束。
  const legacy = aggregateHits(Array.from({ length: 8 }, (_, minute) => makeHit('m-1', 'injected', minute)), HOUR, 3, { stages: ['injected', 'confirmed', 'used'] });
  assert.equal(legacy.get('m-1')?.increment, 3);
});

test('B10·同一 id 同一小时 confirmed / used 共用同一个 cap；injected 不占额度', () => {
  const hits = [
    makeHit('m-1', 'injected', 0),
    makeHit('m-1', 'injected', 1),
    makeHit('m-1', 'confirmed', 2),
    makeHit('m-1', 'confirmed', 3),
  ];
  assert.equal(aggregateHits(hits, HOUR, 3).get('m-1')?.increment, 2, '只计 2 条 confirmed');

  const underCap = aggregateHits([
    makeHit('m-1', 'injected', 0),
    makeHit('m-1', 'confirmed', 1),
  ], HOUR, 3);
  assert.equal(underCap.get('m-1')?.increment, 1, 'injected 不强化也不占额度');

  const mixed = aggregateHits([
    makeHit('m-1', 'confirmed', 0),
    makeHit('m-1', 'used', 1),
    makeHit('m-1', 'used', 2),
    makeHit('m-1', 'confirmed', 3),
  ], HOUR, 3);
  assert.equal(mixed.get('m-1')?.increment, 3, 'confirmed 与 used 共用每小时上限');
});

test('B10·默认 cap 取 rep_per_hour_cap，且按 id 分别限额', () => {
  const hits = [
    ...Array.from({ length: 5 }, (_, minute) => makeHit('m-a', 'confirmed', minute)),
    ...Array.from({ length: 2 }, (_, minute) => makeHit('m-b', 'confirmed', minute)),
  ];
  const grouped = aggregateHits(hits, HOUR);
  assert.equal(grouped.get('m-a')?.increment, 3);
  assert.equal(grouped.get('m-b')?.increment, 2);
});

test('B10·cap=0 不强化；非法 cap 抛 RangeError', () => {
  const hits = [makeHit('m-1', 'confirmed', 0)];
  assert.equal(aggregateHits(hits, HOUR, 0).get('m-1')?.increment, 0);
  for (const cap of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => aggregateHits(hits, HOUR, cap), RangeError);
  }
});

test('B10·小时边界外不计入；confirmed 也参与最新命中时间与 strong 聚合', () => {
  const hits = [
    makeHit('m-1', 'confirmed', 0, { injectedAt: '2026-12-17T05:59:59.999Z' }),
    makeHit('m-1', 'injected', 0, { injectedAt: '2026-12-17T07:00:00.000Z' }),
    makeHit('m-1', 'injected', 5),
    ...Array.from({ length: 3 }, (_, index) => makeHit('m-1', 'confirmed', 10 + index, { clue: 'strong' })),
  ];
  const item = aggregateHits(hits, HOUR, 3).get('m-1');
  assert.ok(item);
  assert.equal(item.increment, 3);
  assert.equal(item.lastHitAt, '2026-12-17T06:12:00.000Z');
  assert.equal(item.strong, true);
});

test('B10·applyReinforcement 只加 capped increment，lastReinforcedAt 不回退', () => {
  const grouped = aggregateHits(
    Array.from({ length: 6 }, (_, minute) => makeHit('m-1', 'confirmed', minute)),
    HOUR,
    3,
  );
  const next = applyReinforcement(makeEntry({ rep: 1 }), grouped.get('m-1'));
  assert.equal(next.rep, 4);
  assert.equal(next.lastReinforcedAt, '2026-12-17T06:05:00.000Z');

  const alreadyNewer = applyReinforcement(
    makeEntry({ rep: 0, lastReinforcedAt: '2026-12-17T06:30:00.000Z' }),
    grouped.get('m-1'),
  );
  assert.equal(alreadyNewer.lastReinforcedAt, '2026-12-17T06:30:00.000Z');
});

test('B10·归档计划对同小时 8 条 confirmed 只强化 cap=3 次', () => {
  const config = resolveConfig({ rep_per_hour_cap: 3 });
  const entry = makeEntry({ createdAt: NOW, lastReinforcedAt: HOUR, rep: 0 });
  const hits = Array.from({ length: 8 }, (_, minute) => makeHit('m-1', 'confirmed', minute));
  const archive = planHourlyArchive({
    entries: [entry], hits, hour: HOUR, now: NOW, clockStable: true, config,
  });
  const after = archive.entries.find(item => item.id === 'm-1');
  assert.ok(after, '条目应仍在归档结果中');
  assert.equal(after.rep, 3);
  assert.equal(after.lastReinforcedAt, '2026-12-17T06:07:00.000Z');
});

// ---------------------------------------------------------------- B13 / B6 手工召回

function recallEntry(id, overrides = {}) {
  const fresh = new Date().toISOString();
  return {
    id,
    file: 'facts.md',
    zone: 'hot',
    tags: ['杂项'],
    lastReinforcedAt: fresh,
    rep: 0,
    confidence: '高',
    pin: false,
    fadeCandidateAt: null,
    fadedAt: null,
    createdAt: fresh,
    topic: '主题',
    summary: '摘要',
    ...overrides,
  };
}

/**
 * 200 条语料：25 条共享「发布方式 / 灰度」标签（DF=12.5%，足够有区分度），
 * 其余 175 条为互不相同的杂项。查询「发布方式」应稳定产出 25 个合格候选，
 * 足以验证默认 5 条与上限 20 条的截取，而不依赖通用词。
 */
function publishCorpus() {
  const fresh = new Date().toISOString();
  const entries = [];
  for (let i = 1; i <= 25; i += 1) {
    const n = String(i).padStart(2, '0');
    entries.push(recallEntry(`m-pub${n}`, {
      tags: ['发布方式', '灰度'],
      topic: `发布流程${n}`,
      summary: `灰度发布流程${n}：先看监控再回滚`,
      createdAt: fresh,
      lastReinforcedAt: fresh,
    }));
  }
  for (let i = 1; i <= 175; i += 1) {
    const n = String(i).padStart(3, '0');
    entries.push(recallEntry(`m-oth${n}`, {
      tags: [`杂项${n}`],
      topic: `其他主题${n}`,
      summary: `普通记录${n}：独立内容`,
      createdAt: fresh,
      lastReinforcedAt: fresh,
    }));
  }
  return entries;
}

async function tempRoot(prefix, run) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(root);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeIndex(root, entries) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
}

/** 记忆库根目录的逐文件快照（相对路径 → 内容 base64），用于证明工具调用只读。 */
async function snapshotTree(root) {
  const files = {};
  async function walk(dir, prefix) {
    let items;
    try {
      items = await readdir(dir, { withFileTypes: true });
    }
    catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const item of items.sort((left, right) => left.name.localeCompare(right.name))) {
      const relative = prefix === '' ? item.name : `${prefix}/${item.name}`;
      const absolute = join(dir, item.name);
      if (item.isDirectory()) await walk(absolute, relative);
      else files[relative] = (await readFile(absolute)).toString('base64');
    }
  }
  await walk(root, '');
  return files;
}

test('B13·memory_recall 与 selectRecall / 自动 createFileRecall 同序同分，默认 3 条并按预算档位分页', async () => {
  await tempRoot('dsh-review-recall-tools-', async (root) => {
    const entries = publishCorpus();
    await writeIndex(root, entries);
    const config = resolveConfig();
    const tools = Object.fromEntries(createMemoryTools(root, config).map(tool => [tool.name, tool]));
    const recall = tools.memory_recall;
    assert.ok(recall, 'memory_recall 工具必须存在');

    const ranked = selectRecall(entries, '发布方式', new Date().toISOString(), createDecayPolicy(config), config);
    assert.ok(ranked.length >= 21, `语料应产出至少 21 个合格候选（实际 ${ranked.length}）`);

    const byDefault = await recall.execute({ query: '发布方式' });
    assert.equal(byDefault.items.length, 3, '默认只取前 3 条（约 800 估算 Token 档）');
    assert.deepEqual(byDefault.items.map(item => item.id), ranked.slice(0, 3).map(item => item.id));
    for (const [index, item] of byDefault.items.entries()) {
      const base = ranked[index];
      assert.deepEqual(Object.keys(item).sort(), ['id', 'match', 'score', 'strength', 'summary', 'topic']);
      assert.equal(item.match, base.match ?? 'summary');
      assert.ok(Math.abs(item.score - base.score) < 1e-6, '工具分数应与共享入口一致');
      assert.ok(Math.abs(item.strength - base.strength) < 1e-6);
      assert.equal(item.topic, base.topic);
      assert.equal(item.summary, base.summary);
    }

    const capped = await recall.execute({ query: '发布方式', limit: 999 });
    assert.equal(capped.items.length, 8, '标准档最多 8 条（约 1500 估算 Token）');
    assert.deepEqual(capped.items.map(item => item.id), ranked.slice(0, 8).map(item => item.id));
    assert.equal(capped.has_more, true);
    const page2 = await recall.execute({ query: '发布方式', limit: 999, cursor: capped.next_cursor });
    assert.ok(page2.items.length > 0, '可用 next_cursor 继续分页');
    const elastic = await recall.execute({ query: '发布方式', tier: 'elastic', limit: 12 });
    assert.equal(elastic.items.length, 12, '弹性档最多 12 条（约 2400 估算 Token）');
    assert.deepEqual(elastic.items.map(item => item.id), ranked.slice(0, 12).map(item => item.id));

    const three = await recall.execute({ query: '发布方式', limit: 3 });
    assert.deepEqual(three.items.map(item => item.id), ranked.slice(0, 3).map(item => item.id));

    // 自动路径 createFileRecall 走同一个 selectRecall：候选全集与排序入口一致。
    const auto = await createFileRecall({ root, config })({
      sessionId: 'session-review', query: '发布方式', current: ['发布方式'], history: [],
      signal: new AbortController().signal,
    });
    assert.deepEqual(auto.map(item => item.id), ranked.map(item => item.id), '自动与手工必须同序');
    assert.deepEqual(auto.slice(0, 8).map(item => item.id), capped.items.map(item => item.id));
    for (const [index, item] of auto.slice(0, 3).entries()) {
      assert.ok(Math.abs(item.score - byDefault.items[index].score) < 1e-6);
      assert.equal(item.match, byDefault.items[index].match);
    }
  });
});

test('B6·时间窗外乘 0.85 后跌破门槛的合格候选仍被工具返回（不做二次过滤）', async () => {
  await tempRoot('dsh-review-recall-time-', async (root) => {
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const entries = [
      recallEntry('m-time', {
        tags: ['发布方式', '灰度'],
        topic: '发布流程',
        summary: '灰度发布流程：先看监控再回滚',
        createdAt: tenDaysAgo,
        lastReinforcedAt: tenDaysAgo,
      }),
      ...Array.from({ length: 40 }, (_, index) => {
        const n = String(index + 1).padStart(2, '0');
        return recallEntry(`m-other${n}`, {
          tags: [`杂项${n}`], topic: `其他主题${n}`, summary: `普通记录${n}：独立内容`,
        });
      }),
    ];
    await writeIndex(root, entries);
    const query = '发布方式 今天';

    // 先用 0 门槛探测：窗外条目带时间因子后的分数 = 基准分 × 0.85。
    const probeConfig = resolveConfig({ recall_threshold: 0 });
    const probe = selectRecall(entries, query, new Date().toISOString(), createDecayPolicy(probeConfig), probeConfig);
    const probeHit = probe.find(item => item.id === 'm-time');
    assert.ok(probeHit, '探针应召回 m-time');
    assert.ok(probeHit.score > 0);
    const baseScore = probeHit.score / 0.85;
    // 门槛卡在 0.85×基准分 与 基准分 之间：乘时间系数前合格，乘完跌破门槛。
    const threshold = baseScore * 0.93;
    const config = resolveConfig({ recall_threshold: threshold, rep_per_hour_cap: 3 });
    assert.ok(threshold > probeHit.score && threshold <= baseScore);

    const expected = selectRecall(entries, query, new Date().toISOString(), createDecayPolicy(config), config);
    const expectedHit = expected.find(item => item.id === 'm-time');
    assert.ok(expectedHit, '共享入口必须保留基准分达线、时间降分后低于门槛的候选');
    assert.ok(expectedHit.score < config.recall_threshold, '时间因子确实把分数压到门槛以下（旧 harness 会二次砍掉）');

    const tools = Object.fromEntries(createMemoryTools(root, config).map(tool => [tool.name, tool]));
    const result = await tools.memory_recall.execute({ query, limit: 20 });
    const hit = result.items.find(item => item.id === 'm-time');
    assert.ok(hit, '手工工具不得按乘后 score 再做二次门槛过滤');
    assert.ok(hit.score < config.recall_threshold);
    assert.ok(Math.abs(hit.score - expectedHit.score) < 1e-6);
    assert.deepEqual(result.items.map(item => item.id), expected.slice(0, 20).map(item => item.id));
  });
});

test('B13·memory_recall 只读：不写 hits、不改 INDEX/rep、整个记忆库文件逐字节不变', async () => {
  await tempRoot('dsh-review-recall-readonly-', async (root) => {
    const entries = [
      recallEntry('m-pub01', { tags: ['发布方式', '灰度'], topic: '发布流程', summary: '灰度发布流程：先看监控再回滚' }),
      recallEntry('m-color1', { tags: ['配色偏好'], topic: '界面配色', summary: '主色 #F0F1F6' }),
      recallEntry('m-reply1', { tags: ['回复语言'], topic: '回复语言', summary: '回复一律用中文' }),
      ...Array.from({ length: 12 }, (_, index) => recallEntry(`m-base${String(index).padStart(2, '0')}`, {
        tags: [`杂项${index}`], topic: `其他${index}`, summary: `独立内容${index}`,
      })),
    ];
    await writeIndex(root, entries);
    const beforeTree = await snapshotTree(root);
    const beforeIndex = await readFile(join(root, 'INDEX.md'), 'utf8');
    const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(tool => [tool.name, tool]));
    const result = await tools.memory_recall.execute({ query: '发布方式 配色偏好 回复语言' });
    assert.ok(result.items.length > 0, '应先真正召回出候选，再验证只读');
    const afterTree = await snapshotTree(root);
    assert.deepEqual(afterTree, beforeTree, '工具调用前后记忆库文件必须逐字节一致');
    assert.equal(Object.keys(afterTree).some(key => key === 'hits' || key.startsWith('hits/')), false, '不得写 hits 分片');
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), beforeIndex);
    const parsed = parseIndexTable(beforeIndex);
    assert.ok(parsed.every(entry => entry.rep === 0), 'rep 不得被手工召回强化');
    for (const item of result.items) assert.ok(beforeIndex.includes(item.id));
  });
});

test('memory_recall·limit 归一化与输入校验', async () => {
  assert.equal(normalizeRecallLimit(undefined), 5);
  assert.equal(normalizeRecallLimit(0), 5);
  assert.equal(normalizeRecallLimit(-3), 5);
  assert.equal(normalizeRecallLimit(2.5), 5);
  assert.equal(normalizeRecallLimit('3'), 5);
  assert.equal(normalizeRecallLimit(Number.NaN), 5);
  assert.equal(normalizeRecallLimit(1), 1);
  assert.equal(normalizeRecallLimit(20), 20);
  assert.equal(normalizeRecallLimit(21), 20);
  assert.equal(normalizeRecallLimit(999), 20);

  await tempRoot('dsh-review-recall-args-', async (root) => {
    await writeIndex(root, publishCorpus());
    const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(tool => [tool.name, tool]));
    for (const args of [{}, { query: '' }, { query: '   ' }, { query: 42 }]) {
      await assert.rejects(async () => tools.memory_recall.execute(args), TypeError);
    }
    for (const limit of [0, 2.5, '3', -10]) {
      const result = await tools.memory_recall.execute({ query: '发布方式', limit });
      assert.equal(result.items.length, 3, `非法 limit=${String(limit)} 应回落默认 3`);
    }
    const clamped = await tools.memory_recall.execute({ query: '发布方式', limit: 999 });
    assert.equal(clamped.items.length, 8);
    const elastic = await tools.memory_recall.execute({ query: '发布方式', limit: 999, tier: 'elastic' });
    assert.equal(elastic.items.length, 12);
  });
});
