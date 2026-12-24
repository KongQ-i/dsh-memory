/**
 * 2.8.0 夜穹星表模型：
 * - 真实条目注入才生成星；没有样例兜底、没有真实快照；
 * - 五域任意偏斜、空库、重复 id、超过 4200 条均安全；
 * - 同一条目在不同规模/刷新中星位稳定，坐标唯一且在立方体内；
 * - 星链只选可见星，GPU 缓冲顺序与条目索引一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const start = client.indexOf('/* <sky-model>');
const end = client.indexOf('/* </sky-model> */', start);
assert.ok(start > 0 && end > start, 'client.js 中应存在 sky-model 区块');
const code = client.slice(start, end) + '\n;globalThis.__sky = { skyBuildDataset, skyRankRelated, skyBuildStarBuffer, skyBuildCategoryPositions, SKY_CATS, SKY_CAP };';
const context = {};
new Function('globalThis', code)(context);
const { skyBuildDataset, skyRankRelated, skyBuildStarBuffer, SKY_CATS, SKY_CAP } = context.__sky;

const CATS = ['work', 'profile', 'agreement', 'other', 'self'];
function entry(i, cat, extra = {}) {
  const d = new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString();
  return {
    id: `m-${String(i).padStart(5, '0')}`,
    topic: `主题 ${i} ${cat}`,
    summary: `摘要 ${i} 用于测试 ${cat}`,
    tags: [cat, '标签' + (i % 11)],
    zone: i % 5 === 0 ? 'faded' : 'hot',
    pin: i % 37 === 0,
    confidence: ['高', '中', '低'][i % 3],
    rep: i % 13,
    createdAt: d,
    lastReinforcedAt: d,
    ...extra,
  };
}
function fnOf(raw) { return raw.__cat || 'other'; }
function uniqueOk(list) {
  const seen = new Set();
  let maxAbs = 0;
  for (const e of list) {
    assert.ok(Number.isFinite(e.x) && Number.isFinite(e.y) && Number.isFinite(e.z), '坐标必须有限');
    maxAbs = Math.max(maxAbs, Math.abs(e.x), Math.abs(e.y), Math.abs(e.z));
    assert.ok(Math.max(Math.abs(e.x), Math.abs(e.y), Math.abs(e.z)) <= 1, '坐标必须在 [-1,1]^3');
    const key = `${e.x},${e.y},${e.z}`;
    assert.equal(seen.has(key), false, '坐标必须唯一');
    seen.add(key);
  }
  assert.ok(maxAbs <= 1);
}

test('空输入不造星，字段异常与重复 id 安全收敛', () => {
  for (const bad of [undefined, null, [], 'oops', 42]) {
    const ds = skyBuildDataset(bad, fnOf);
    assert.equal(ds.entries.length, 0);
    assert.equal(ds.edges.length, 0);
    assert.equal(ds.meta.shown, 0);
    assert.equal(skyBuildStarBuffer(ds).length, 0);
  }
  const list = [null, {}, { id: 'x', topic: 7 }, { id: 'dup', topic: '第一条', tags: ['a'] }, { id: 'dup', topic: '第二条' }, { id: 'ok', topic: '唯一' }];
  const ds = skyBuildDataset(list, fnOf);
  assert.deepEqual(ds.entries.map(e => e.topic), ['第一条', '唯一']);
  assert.equal(ds.meta.duplicates, 1);
  assert.equal(ds.meta.invalid, 3);
  // 缺失 id 时仍然有稳定编号与有限坐标
  const anon = skyBuildDataset([{ topic: '匿名一' }, { topic: '匿名二' }, { id: '', topic: '匿名三' }], fnOf);
  assert.equal(anon.entries.length, 3);
  uniqueOk(anon.entries);
});

test('五域任意偏斜与单类别都生成有限且唯一的星位', () => {
  const single = [];
  for (const cat of CATS) {
    const list = Array.from({ length: 4200 }, (_, i) => entry(i, cat, { __cat: cat }));
    const ds = skyBuildDataset(list, fnOf);
    assert.equal(ds.entries.length, SKY_CAP, `${cat} 满 4200 条`);
    assert.equal(ds.counts[cat], 4200);
    assert.ok(ds.entries.every(e => e.category === cat));
    uniqueOk(ds.entries);
    assert.ok(ds.edges.length > 0, `${cat} 单类别仍形成星座连线`);
    // 只有 1 条时也能落位，不应抛出锚星溢出
    const one = skyBuildDataset([entry(0, cat, { __cat: cat })], fnOf);
    assert.equal(one.entries.length, 1);
    uniqueOk(one.entries);
    assert.equal(one.edges.length, 0, '缺失的锚星不产生残缺边');
  }
});

test('真实配比 354 与 4200 全部唯一，分类由注入函数而非预览启发式决定', () => {
  const list354 = Array.from({ length: 354 }, (_, i) => entry(i, CATS[i % 5], { __cat: CATS[i % 5], tags: ['约定'] }));
  const ds = skyBuildDataset(list354, fnOf);
  assert.equal(ds.entries.length, 354);
  assert.equal(ds.counts.work, 71);
  assert.equal(ds.counts.profile, 71);
  assert.equal(ds.counts.agreement, 71);
  assert.equal(ds.counts.other, 71);
  assert.equal(ds.counts.self, 70);
  uniqueOk(ds.entries);
  assert.equal(ds.edges.length > 0, true);

  const list4200 = Array.from({ length: 4200 }, (_, i) => entry(i, CATS[i % 5], { __cat: CATS[i % 5] }));
  const ds4 = skyBuildDataset(list4200, fnOf);
  assert.equal(ds4.entries.length, 4200);
  uniqueOk(ds4.entries);
  assert.ok(ds4.edges.length >= 150, '满容量下全部锚星边都在');
});

test('刷新与小规模子集不移动保留条目的星位', () => {
  const base = Array.from({ length: 300 }, (_, i) => entry(i, CATS[i % 5], { __cat: CATS[i % 5] }));
  const full = skyBuildDataset(base, fnOf);
  const pos = new Map(full.entries.map(e => [e.id, [e.x, e.y, e.z, e.anchor, e.asterism]]));
  // 减小显示星数 = 按全量强度顺序保留前缀；每一类的保留项都是本类强度前缀。
  const keptIds = new Set(full.entries.slice(0, 128).map(e => e.id));
  const subset = base.filter(e => keptIds.has(e.id)).map(e => ({ ...e }));
  const small = skyBuildDataset(subset, fnOf);
  for (const e of small.entries) {
    const prev = pos.get(e.id);
    assert.ok(prev, '子集条目来自全量');
    assert.deepEqual([e.x, e.y, e.z, e.anchor, e.asterism], prev, `${e.id} 的星位与锚点身份不得因减星/刷新变化`);
  }
  const again = skyBuildDataset(base.slice().reverse(), fnOf);
  assert.deepEqual(again.entries.map(e => [e.id, e.x, e.y, e.z]), full.entries.map(e => [e.id, e.x, e.y, e.z]));
});

test('超过 4200 条时只保留强度最高的 4200 条并明确上报', () => {
  const list = Array.from({ length: 4300 }, (_, i) => entry(i, CATS[i % 5], { __cat: CATS[i % 5] }));
  const ds = skyBuildDataset(list, fnOf);
  assert.equal(ds.entries.length, 4200);
  assert.equal(ds.meta.capped, true);
  assert.equal(ds.meta.total, 4300);
  assert.equal(ds.meta.shown, 4200);
  uniqueOk(ds.entries);
});

test('星链排除自身与被减星隐藏项，按共享标签优先且总能补足可见相关星', () => {
  const list = Array.from({ length: 8 }, (_, i) => entry(i, CATS[i % 5], {
    __cat: CATS[i % 5], tags: i === 0 || i === 3 || i === 5 ? ['星图', '约定'] : ['星图', '其他' + i],
    rep: 0, pin: false, zone: 'hot', confidence: '中', createdAt: '2025-03-01T00:00:00.000Z', topic: `同名主题 ${i}`, summary: '同摘要',
  }));
  const ds = skyBuildDataset(list, fnOf);
  const rel = skyRankRelated(ds, 0, ds.entries.length, null, 3);
  assert.equal(rel.length, 3);
  assert.equal(new Set(rel).size, 3);
  assert.equal(rel.includes(0), false);
  // 全部可见、相同基础分时，共享两个标签的 3/5 应进入前三
  assert.deepEqual(rel.slice().sort(), [3, 5, rel[2]].sort());
  // 被滑块隐藏的下标不得出现在星链，剩余可见不足 3 时只给实际数量
  const hidden = skyRankRelated(ds, 0, 2, null, 3);
  assert.equal(hidden.length, 1);
  assert.ok(hidden.every(i => i > 0 && i < 2));
  assert.equal(skyRankRelated(ds, 0, 1, null, 3).length, 0);
  // 前端可见性打分：不可见项必须被排除
  const scored = skyRankRelated(ds, 0, ds.entries.length, i => (i === 3 ? 0 : 1), 3);
  assert.equal(scored.includes(3), false);
});

test('GPU 缓冲与条目索引一一对应，数值有限且在合理范围', () => {
  const list = Array.from({ length: 128 }, (_, i) => entry(i, CATS[i % 5], { __cat: CATS[i % 5] }));
  const ds = skyBuildDataset(list, fnOf);
  const buf = skyBuildStarBuffer(ds);
  assert.equal(buf.length, ds.entries.length * 15);
  for (let i = 0; i < ds.entries.length; i++) {
    const o = i * 15, e = ds.entries[i];
    assert.ok(buf.every(v => Number.isFinite(v)), '缓冲不得含 NaN/Infinity');
    assert.equal(buf[o], Math.fround(e.x));
    assert.equal(buf[o + 1], Math.fround(e.y));
    assert.equal(buf[o + 2], Math.fround(e.z));
    assert.equal(buf[o + 12], i, '缓冲实例索引必须等于条目下标');
    // 先按 0.15…2.12 截断，再乘视差深度（约 0.87…1.13），故最终幅度不超过 2.4。
    assert.ok(buf[o + 6] > 0 && buf[o + 6] <= 2.4);
    assert.ok(buf[o + 7] >= 4.2 && buf[o + 7] <= 62.56);
    assert.ok(buf[o + 8] > 0.4);
    assert.ok(buf[o + 14] === 1 || buf[o + 14] === 0);
  }
  // 前缀：只显示前 N 条时，前 N 个实例与全量缓冲逐浮点一致
  const sub = skyBuildDataset(ds.entries.slice(0, 64).map(e => ({ ...e })), raw => raw.category);
  const subBuf = skyBuildStarBuffer(sub);
  for (const e of sub.entries) {
    const fi = ds.entries.findIndex(x => x.id === e.id), si = sub.entries.indexOf(e);
    const a = fi * 15, b = si * 15;
    for (let k = 0; k < 15; k++) if (k !== 12) assert.equal(subBuf[b + k], buf[a + k], `前缀实例字段 ${k}`);
  }
});

test('分类对象与缺失分类均收敛到合法五域，未知分类落到其他', () => {
  const list = [
    entry(1, '', { __cat: { key: 'profile' }, tags: [] }),
    entry(2, '', { __cat: '__proto__' }),
    entry(3, '', { __cat: 'unknown' }),
    entry(4, '', { __cat: undefined }),
  ];
  const ds = skyBuildDataset(list, fnOf);
  assert.equal(ds.entries.filter(e => e.category === 'profile').length, 1);
  assert.equal(ds.entries.filter(e => e.category === 'other').length, 3);
  assert.equal(Object.keys(SKY_CATS).length, 5);
  assert.equal(SKY_CATS.work.rgb.length, 3);
});

test('客户端接入只引用 /status 数据，不内嵌真实快照或样例表', () => {
  const section = client.slice(start, client.indexOf('/* <sky-section:end> */'));
  assert.equal(section.includes('__REAL_MEMORIES__'), false, '不得引用真实记忆快照');
  assert.equal(section.includes('real-memories.js'), false, '不得加载私有快照脚本');
  assert.equal(section.includes('BASES'), false, '生产端不包含样例记忆正文');
  assert.equal(section.includes('setLiveEntries'), false, '不保留预览桩接口');
  assert.match(client, /skyCategoryKey[\s\S]{0,300}categoryOf/);
  assert.match(client, /h\(SkyView,[\s\S]{0,900}entries,/);
  assert.match(client, /setSkyFallback\(true\)/);
});
