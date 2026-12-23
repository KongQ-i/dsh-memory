// 2.6.0 本地语义向量：模块契约、缓存/失效、阈值/混合、失败降级、批构建。全部使用 fake encoder，离线可跑。
// 仓库内直接跑 src 的 TS（Node 24 原生类型剥离）；安装包/发行版没有 src 时回落 dist。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const srcSemantic = resolve(here, '../src/core/semantic-index.ts');
const srcEmbedding = resolve(here, '../src/core/embedding.ts');
const semantic = await import(pathToFileURL(existsSync(srcSemantic) ? srcSemantic : resolve(here, '../dist/core/semantic-index.js')).href);
const embedding = await import(pathToFileURL(existsSync(srcEmbedding) ? srcEmbedding : resolve(here, '../dist/core/embedding.js')).href);

const {
  SemanticIndex, createSemanticIndex, getDefaultSemanticIndex, resetDefaultSemanticIndex,
  semanticQuery, trySemanticQuery, entryEmbeddingText, entryContentHash, EMBEDDING_TEXT_VERSION,
} = semantic;
const {
  LocalEmbeddingEncoder, EmbeddingUnavailableError, isEmbeddingUnavailableError, toEmbeddingError,
  EMBEDDING_MODEL_PROFILES, DEFAULT_EMBEDDING_PROFILE, resolveProfile,
} = embedding;

// ---------------------------------------------------------------------------
// 测试工具：确定性 fake encoder（按关键词命中维度）
// ---------------------------------------------------------------------------

const FEATURES = [
  ['支付', '回调', '订单', 'payment', 'idempotency'],
  ['咖啡', '美式', '饮料', 'coffee'],
  ['数据库', 'postgresql', 'mysql'],
  ['日志', '脱敏', '密钥', 'log'],
];

function normalize(vec) {
  let norm = 0;
  for (const x of vec) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Float32Array.from(vec, x => x / norm);
}

function vectorFor(text, dim = 4) {
  const lower = String(text).toLowerCase();
  const vec = new Float32Array(dim);
  for (let d = 0; d < Math.min(dim, FEATURES.length); d++) {
    for (const keyword of FEATURES[d]) {
      if (lower.includes(keyword)) vec[d] += 1;
    }
  }
  if (!vec.some(x => x !== 0)) vec[dim - 1] = 0.05;
  return normalize(vec);
}

function makeFakeEncoder(options = {}) {
  const encoder = {
    modelId: options.modelId ?? 'fake-v1',
    dim: options.dim ?? 4,
    calls: [],
    delayMs: options.delayMs ?? 0,
    failWith: options.failWith ?? null,
    custom: options.custom ?? null,
    async embed(texts, opts = {}) {
      encoder.calls.push({ texts: [...texts], kind: opts.kind ?? 'passage' });
      if (encoder.delayMs > 0) await new Promise(r => setTimeout(r, encoder.delayMs));
      if (typeof encoder.failWith === 'function') {
        const failure = encoder.failWith(texts, opts, encoder.calls.length);
        if (failure) throw failure;
      } else if (encoder.failWith) {
        throw encoder.failWith;
      }
      if (encoder.custom) return encoder.custom(texts, opts);
      return texts.map(text => vectorFor(text, encoder.dim));
    },
    status() {
      return { state: 'ready', model: encoder.modelId, modelDir: '', dim: encoder.dim, degraded: false, modelPresent: true };
    },
  };
  return encoder;
}

const ENTRIES = [
  { id: 'pay', topic: '支付回调丢单排查', summary: '支付回调偶发丢单，根因是处理超时后没有幂等重试，保留 idempotency key 并加补偿任务', tags: ['支付', '踩坑'], value: 'TOP_SECRET_BODY', reason: 'SECRET_REASON' },
  { id: 'coffee', topic: '咖啡偏好', summary: '用户喝咖啡不加糖，喜欢冰美式', tags: ['生活', '偏好'] },
  { id: 'db', topic: '数据库选型', summary: '项目数据库确定使用 PostgreSQL 16', tags: ['项目', '决策'] },
  { id: 'log', topic: '日志脱敏要求', summary: '插件运行日志不能写入记忆正文、用户完整问题和密钥', tags: ['安全', '日志'] },
];

function makeTmpDir(prefix = 'dsh-memory-embed-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('契约：惰性、只编码主题+摘要+标签、不改入参、按相似度降序返回', async () => {
  const encoder = makeFakeEncoder();
  const index = createSemanticIndex({ encoder, cacheFile: null });
  assert.ok(index instanceof SemanticIndex);
  assert.equal(encoder.calls.length, 0, '构造索引不得触发编码');
  assert.equal(index.status().state, 'ready');

  const frozen = ENTRIES.map(e => Object.freeze({ ...e, tags: Object.freeze([...e.tags]) }));
  const before = JSON.stringify(frozen);
  const result = await index.query(frozen, '用户付了钱但订单回调丢了怎么办', { topK: 2 });
  assert.equal(result.length, 2);
  assert.equal(result[0].id, 'pay');
  assert.ok(result[0].similarity > 0.9, `支付查询应高度命中：${result[0].similarity}`);
  assert.ok(result[0].similarity >= result[1].similarity);
  assert.deepEqual(Object.keys(result[0]).sort(), ['id', 'score', 'similarity']);
  assert.equal(result[0].score, result[0].similarity);
  assert.equal(JSON.stringify(frozen), before, '不得修改传入条目');

  const passageCalls = encoder.calls.filter(c => c.kind === 'passage');
  const queryCalls = encoder.calls.filter(c => c.kind === 'query');
  assert.equal(passageCalls.length, 1);
  assert.equal(queryCalls.length, 1);
  assert.deepEqual(queryCalls[0].texts, ['用户付了钱但订单回调丢了怎么办']);
  const allPassageText = passageCalls.flatMap(c => c.texts).join('\n');
  assert.ok(!allPassageText.includes('TOP_SECRET_BODY'), '不得编码正文 value');
  assert.ok(!allPassageText.includes('SECRET_REASON'), '不得编码正文 reason');
  assert.ok(allPassageText.includes('支付回调丢单排查'));
  assert.ok(allPassageText.includes('支付、踩坑'));
  assert.ok(index.status().cache.lastIndex.total === 4 && index.status().cache.lastIndex.indexed === 4);

  // 空/边界输入不触发编码
  const callsBefore = encoder.calls.length;
  assert.deepEqual(await index.query(frozen, '   '), []);
  assert.deepEqual(await index.query([], '支付'), []);
  assert.deepEqual(await index.query(frozen, '支付', { topK: 0 }), []);
  assert.deepEqual(await index.query(frozen, '支付', { topK: -3 }), []);
  assert.equal(encoder.calls.length, callsBefore);
});

test('缓存：同内容复用、内容更新/新增只增量重算、invalidate 与 prune 生效', async () => {
  const encoder = makeFakeEncoder();
  const index = createSemanticIndex({ encoder, cacheFile: null });
  await index.query(ENTRIES, '支付回调', { topK: 4 });
  const countPassages = () => encoder.calls.filter(c => c.kind === 'passage').length;
  assert.equal(countPassages(), 1);
  assert.equal(encoder.calls.at(-1).kind, 'query');

  // 第二次查询：只编码查询文本
  await index.query(ENTRIES, '咖啡', { topK: 4 });
  assert.equal(countPassages(), 1, '未变化条目不应重复编码');
  assert.equal(encoder.calls.at(-1).kind, 'query');

  // 仅修改 pay 的摘要：只重算 pay
  const updated = ENTRIES.map(e => e.id === 'pay' ? { ...e, summary: '支付回调丢单修复为数据库补偿任务' } : e);
  await index.query(updated, '支付', { topK: 4 });
  assert.equal(countPassages(), 2);
  const reencoded = encoder.calls.slice().reverse().find(c => c.kind === 'passage');
  assert.equal(reencoded.texts.length, 1);
  assert.ok(reencoded.texts[0].includes('数据库补偿任务'));
  assert.equal(index.status().cache.memoryEntries, 4);

  // 新增一条：只编码新条目
  const extended = [...updated, { id: 'new', topic: '新记忆', summary: '咖啡与数据库', tags: ['新'] }];
  await index.query(extended, '新记忆', { topK: 6 });
  assert.equal(countPassages(), 3);
  const added = encoder.calls.slice().reverse().find(c => c.kind === 'passage');
  assert.deepEqual(added.texts, [entryEmbeddingText(extended.at(-1))]);

  // invalidate(id)：只让该 id 重算
  index.invalidate('coffee');
  await index.query(extended, '咖啡', { topK: 6 });
  assert.equal(countPassages(), 4);
  const afterInvalidate = encoder.calls.slice().reverse().find(c => c.kind === 'passage');
  assert.equal(afterInvalidate.texts.length, 1);
  assert.ok(afterInvalidate.texts[0].includes('咖啡偏好'));

  // prune：剔除不在活跃集合中的缓存
  const removed = index.prune(['pay', 'db', 'log', 'new']);
  assert.equal(removed, 1);
  assert.equal(index.status().cache.memoryEntries, 4);

  // invalidate()：全清，下次全量重算
  index.invalidate();
  assert.equal(index.status().cache.memoryEntries, 0);
  const before = countPassages();
  await index.query(extended, '数据库', { topK: 6 });
  assert.equal(countPassages(), before + 1);
  assert.equal(encoder.calls.slice().reverse().find(c => c.kind === 'passage').texts.length, 5);
});

test('磁盘缓存：落盘不含原文、跨实例复用、损坏/模型/维度不匹配自动重建', async () => {
  const dir = makeTmpDir();
  try {
    const cacheFile = join(dir, 'nested', 'vectors.json');
    const encoder1 = makeFakeEncoder();
    const index1 = createSemanticIndex({ encoder: encoder1, cacheFile });
    await index1.build(ENTRIES);
    assert.ok(existsSync(cacheFile));
    const raw = readFileSync(cacheFile, 'utf8');
    for (const e of ENTRIES) {
      assert.ok(!raw.includes(e.topic), `缓存文件不得包含主题原文：${e.topic}`);
      assert.ok(!raw.includes(e.summary), '缓存文件不得包含摘要原文');
    }
    assert.ok(!raw.includes('TOP_SECRET_BODY'));
    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.model, 'fake-v1');
    assert.equal(parsed.dim, 4);
    assert.equal(parsed.textVersion, EMBEDDING_TEXT_VERSION);
    assert.equal(Object.keys(parsed.entries).length, 4);
    assert.equal(typeof parsed.entries.pay.vector, 'string');

    // 新实例同模型：只编码查询，不重编码条目
    const encoder2 = makeFakeEncoder();
    const index2 = createSemanticIndex({ encoder: encoder2, cacheFile });
    const r2 = await index2.query(ENTRIES, '用户想喝咖啡', { topK: 2 });
    assert.equal(r2[0].id, 'coffee');
    assert.deepEqual(encoder2.calls.map(c => c.kind), ['query']);
    assert.equal(index2.status().cache.diskEntries, 4);
    assert.equal(index2.status().cache.cacheCorrupt, false);

    // 损坏文件：自动重建并重写
    writeFileSync(cacheFile, '{not valid json', 'utf8');
    const encoder3 = makeFakeEncoder();
    const index3 = createSemanticIndex({ encoder: encoder3, cacheFile });
    const built3 = await index3.build(ENTRIES);
    assert.equal(built3.encoded, 4);
    assert.equal(index3.status().cache.cacheCorrupt, true);
    assert.doesNotThrow(() => JSON.parse(readFileSync(cacheFile, 'utf8')));

    // 模型 id 不匹配：丢弃旧缓存重算
    const encoder4 = makeFakeEncoder({ modelId: 'fake-v2' });
    const index4 = createSemanticIndex({ encoder: encoder4, cacheFile });
    const built4 = await index4.build(ENTRIES);
    assert.equal(built4.encoded, 4);
    assert.equal(built4.reused, 0);
    assert.equal(index4.status().cache.cacheCorrupt, true);
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).model, 'fake-v2');

    // 同模型 id 但维度变化：维度校验丢弃
    const encoder5 = makeFakeEncoder({ modelId: 'fake-v2', dim: 8 });
    const index5 = createSemanticIndex({ encoder: encoder5, cacheFile });
    const built5 = await index5.build(ENTRIES);
    assert.equal(built5.encoded, 4);
    assert.equal(index5.status().cache.cacheCorrupt, true);
    assert.equal(index5.status().dim, 8);
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).dim, 8);

    // 写盘失败（缓存路径被一个同名目录占据）只降级为内存缓存，不抛错
    const dirAsFile = join(dir, 'is-a-directory');
    mkdirSync(dirAsFile);
    const encoder6 = makeFakeEncoder();
    const index6 = createSemanticIndex({ encoder: encoder6, cacheFile: dirAsFile });
    const built6 = await index6.build(ENTRIES);
    assert.equal(built6.indexed, 4);
    assert.equal(index6.status().cache.memoryEntries, 4);
    const r6 = await index6.query(ENTRIES, '数据库', { topK: 1 });
    assert.equal(r6[0].id, 'db');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LRU：内存上限生效，被淘汰的向量仍可从磁盘缓存取回而不重编码', async () => {
  const dir = makeTmpDir();
  try {
    const cacheFile = join(dir, 'lru.json');
    const encoder1 = makeFakeEncoder();
    const index1 = createSemanticIndex({ encoder: encoder1, cacheFile, maxEntries: 2 });
    await index1.query(ENTRIES, '支付', { topK: 4 });
    assert.equal(index1.status().cache.memoryEntries, 2);
    assert.equal(index1.status().cache.diskEntries, 4);

    const encoder2 = makeFakeEncoder();
    const index2 = createSemanticIndex({ encoder: encoder2, cacheFile, maxEntries: 2 });
    const r = await index2.query(ENTRIES, '日志脱敏', { topK: 4 });
    assert.equal(r[0].id, 'log');
    assert.deepEqual(encoder2.calls.map(c => c.kind), ['query'], '被 LRU 淘汰的向量应从磁盘缓存命中，而不是重编码');
    assert.ok(index2.status().cache.memoryEntries <= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('阈值/topK/混合排序：minSimilarity 按原始余弦过滤；lexical 参与混合分并夹到 [0,1]', async () => {
  const encoder = makeFakeEncoder();
  const index = createSemanticIndex({ encoder, cacheFile: null });
  const all = await index.query(ENTRIES, '支付回调 咖啡', { topK: 4 });
  assert.equal(all.length, 4);
  assert.deepEqual(all.map(c => c.id), ['pay', 'coffee', 'db', 'log']);
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].score >= all[i].score);

  const topTwo = all.slice(0, 2);
  const threshold = (topTwo[0].similarity + topTwo[1].similarity) / 2;
  assert.ok(threshold > 0 && threshold < 1);
  const filtered = await index.query(ENTRIES, '支付回调 咖啡', { topK: 4, minSimilarity: threshold });
  assert.deepEqual(filtered.map(c => c.id), [topTwo[0].id]);
  for (const c of filtered) assert.ok(c.similarity >= threshold);

  // 纯语义分：支付查询下 pay 最高、其余较低
  const pure = await index.query(ENTRIES, '支付回调', { topK: 4 });
  assert.equal(pure[0].id, 'pay');
  const low = pure.at(-1);
  // 给最低分条目很高词面分：混合后冲到第一（lexicalWeight=0.8）
  const lexical = new Map([[low.id, 1], ['pay', 0]]);
  const hybrid = await index.query(ENTRIES, '支付回调', { topK: 4, lexical, lexicalWeight: 0.8 });
  assert.equal(hybrid[0].id, low.id);
  for (const c of hybrid) {
    assert.equal(typeof c.lexical, 'number');
    assert.equal(c.lexical, c.id === low.id ? 1 : 0);
    assert.ok(Math.abs(c.score - (0.2 * c.similarity + 0.8 * c.lexical)) < 1e-6);
  }
  // 原始 similarity 不因 lexical 改变
  const purePay = pure.find(c => c.id === 'pay');
  const hybridPay = hybrid.find(c => c.id === 'pay');
  assert.ok(Math.abs(purePay.similarity - hybridPay.similarity) < 1e-9);

  // lexical 原始值越界会被夹到 [0,1]；缺失按 0；普通对象也可用；minSimilarity 仍按原始 sim 过滤
  const lexicalRaw = { [low.id]: 5, pay: -2 };
  const hybrid2 = await index.query(ENTRIES, '支付回调', { topK: 4, lexical: lexicalRaw, lexicalWeight: 0.5, minSimilarity: threshold });
  assert.equal(hybrid2.length, 1, 'minSimilarity 过滤原始 similarity，不受 lexical 影响');
  assert.equal(hybrid2[0].id, 'pay');
  assert.equal(hybrid2[0].lexical, 0);
  const hybridAll = await index.query(ENTRIES, '支付回调', { topK: 4, lexical: lexicalRaw, lexicalWeight: 0.5 });
  assert.equal(hybridAll.find(c => c.id === low.id).lexical, 1);
  assert.equal(hybridAll.find(c => c.id === 'db').lexical, 0);

  // 并列时按 id 升序稳定排序
  const tieEncoder = makeFakeEncoder({ custom: async texts => texts.map(() => Float32Array.from([1, 0, 0, 0])) });
  const tieIndex = createSemanticIndex({ encoder: tieEncoder, cacheFile: null });
  const tie = await tieIndex.query([
    { id: 'z', topic: 'x', summary: 'x' },
    { id: 'a', topic: 'y', summary: 'y' },
    { id: 'm', topic: 'z', summary: 'z' },
  ], '任意', { topK: 3 });
  assert.deepEqual(tie.map(c => c.id), ['a', 'm', 'z']);
  assert.ok(tie.every(c => c.similarity === 1 && c.score === 1));
});

test('失败降级：query 抛可识别错误，tryQuery 返回 degraded 结构；超时/中断及时返回', async () => {
  const timeoutEncoder = makeFakeEncoder({ failWith: new EmbeddingUnavailableError('TIMEOUT', 'fake timeout') });
  const index = createSemanticIndex({ encoder: timeoutEncoder, cacheFile: null });
  await assert.rejects(index.query(ENTRIES, '支付', { timeoutMs: 500 }), err => {
    assert.ok(err instanceof EmbeddingUnavailableError);
    assert.equal(err.code, 'TIMEOUT');
    assert.equal(err.name, 'EmbeddingUnavailableError');
    assert.equal(isEmbeddingUnavailableError(err), true);
    return true;
  });
  const outcome = await index.tryQuery(ENTRIES, '支付', { timeoutMs: 500 });
  assert.deepEqual(outcome, { ok: false, candidates: [], degraded: true, error: { code: 'TIMEOUT', message: 'fake timeout' } });

  for (const [thrown, expected] of [
    [new Error('boom'), 'INFERENCE_FAILED'],
    [new Error('out of memory allocating tensor'), 'RESOURCE'],
    [new Error('std::bad_alloc'), 'RESOURCE'],
  ]) {
    const enc = makeFakeEncoder({ failWith: thrown });
    const idx = createSemanticIndex({ encoder: enc, cacheFile: null });
    const res = await idx.tryQuery(ENTRIES, '支付');
    assert.equal(res.ok, false);
    assert.equal(res.degraded, true);
    assert.equal(res.error.code, expected);
    assert.deepEqual(res.candidates, []);
    await assert.rejects(idx.query(ENTRIES, '支付'), err => err instanceof EmbeddingUnavailableError && err.code === expected);
  }

  // 慢 encoder：ignores timeout → 调用方仍在预算附近拿回 TIMEOUT
  const slow = makeFakeEncoder({ delayMs: 250 });
  const slowIndex = createSemanticIndex({ encoder: slow, cacheFile: null });
  const started = Date.now();
  await assert.rejects(slowIndex.query(ENTRIES, '支付', { timeoutMs: 60 }), err => err.code === 'TIMEOUT');
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200, `超时应在预算附近返回，实际 ${elapsed}ms`);

  // AbortSignal：调用前已中断 / 等待中中断
  const fast = makeFakeEncoder({ delayMs: 40 });
  const abortIndex = createSemanticIndex({ encoder: fast, cacheFile: null });
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(abortIndex.query(ENTRIES, '支付', { signal: pre.signal }), err => err.code === 'ABORTED');
  const mid = new AbortController();
  setTimeout(() => mid.abort(), 20);
  const t0 = Date.now();
  const midOutcome = await abortIndex.tryQuery(ENTRIES, '支付', { signal: mid.signal, timeoutMs: 3000 });
  const midElapsed = Date.now() - t0;
  assert.equal(midOutcome.ok, false);
  assert.equal(midOutcome.error.code, 'ABORTED');
  assert.ok(midElapsed < 220, `中断应尽快返回，实际 ${midElapsed}ms`);

  // encoder 返回非法结果
  for (const [custom, code] of [
    [async texts => texts.map(() => new Float32Array(0)), 'INFERENCE_FAILED'],
    [async texts => texts.slice(1).map(() => new Float32Array([1, 0, 0, 0])), 'INFERENCE_FAILED'],
    [async texts => texts.map(() => Float32Array.from([Number.NaN, 0, 0, 0])), 'INFERENCE_FAILED'],
    [async texts => texts.map((t, i) => new Float32Array(i === 0 ? [1, 0, 0, 0] : [1, 0, 0, 0, 0])), 'INFERENCE_FAILED'],
  ]) {
    const enc = makeFakeEncoder({ custom });
    const idx = createSemanticIndex({ encoder: enc, cacheFile: null });
    await assert.rejects(idx.query(ENTRIES, '支付'), err => err instanceof EmbeddingUnavailableError && err.code === code);
  }
});

test('批量构建：按 chunkSize 有界分批、进度回传、二次构建零重算、超时续建', async () => {
  const entries = Array.from({ length: 100 }, (_, i) => ({
    id: `m${String(i).padStart(3, '0')}`, topic: `主题${i}`,
    summary: i % 4 === 0 ? '支付回调' : i % 4 === 1 ? '咖啡美式' : i % 4 === 2 ? '数据库 PostgreSQL' : '日志脱敏', tags: ['批量'],
  }));
  const encoder = makeFakeEncoder();
  const index = createSemanticIndex({ encoder, cacheFile: null, chunkSize: 16 });
  const progress = [];
  const built = await index.build(entries, { onProgress: p => progress.push(p) });
  assert.deepEqual({ ...built, durationMs: 0 }, { total: 100, indexed: 100, encoded: 100, reused: 0, durationMs: 0, partial: false });
  const passageCalls = encoder.calls.filter(c => c.kind === 'passage');
  assert.deepEqual(passageCalls.map(c => c.texts.length), [16, 16, 16, 16, 16, 16, 4]);
  assert.ok(passageCalls.every(c => c.kind === 'passage'));
  assert.equal(progress.length, 7);
  assert.equal(progress.at(-1).indexed, 100);
  assert.ok(progress.every((p, i) => i === 0 || p.indexed > progress[i - 1].indexed));

  const again = await index.build(entries);
  assert.equal(again.encoded, 0);
  assert.equal(again.reused, 100);
  assert.equal(again.indexed, 100);
  assert.equal(encoder.calls.filter(c => c.kind === 'passage').length, 7, '二次构建不得重复编码');
  assert.deepEqual(await index.build([]), { total: 0, indexed: 0, encoded: 0, reused: 0, durationMs: 0, partial: false });

  // 超时续建：磁盘缓存保留已完成批次
  const dir = makeTmpDir();
  try {
    const cacheFile = join(dir, 'partial.json');
    const slow = makeFakeEncoder({ delayMs: 120 });
    const partialIndex = createSemanticIndex({ encoder: slow, cacheFile, chunkSize: 8 });
    const total = 64;
    const big = Array.from({ length: total }, (_, i) => ({ id: `p${i}`, topic: `主题${i}`, summary: i % 2 ? '咖啡美式' : '支付回调', tags: ['t'] }));
    const t0 = Date.now();
    const partial = await partialIndex.build(big, { timeoutMs: 170 });
    const elapsed = Date.now() - t0;
    assert.equal(partial.partial, true);
    assert.equal(partial.total, total);
    assert.ok(partial.encoded >= 8 && partial.encoded < total, `部分完成 encoded=${partial.encoded}`);
    assert.equal(partial.indexed, partial.encoded);
    assert.ok(elapsed < 400, `超时构建应快速返回，实际 ${elapsed}ms`);
    const saved = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.equal(Object.keys(saved.entries).length, partial.encoded, '已完成批次的进度必须落盘');
    assert.equal(partialIndex.status().cache.diskEntries, partial.encoded);

    slow.delayMs = 0;
    const resumed = await partialIndex.build(big, { timeoutMs: 5000 });
    assert.equal(resumed.partial, false);
    assert.equal(resumed.indexed, total);
    assert.equal(resumed.reused, partial.encoded);
    assert.equal(resumed.encoded, total - partial.encoded);
    assert.equal(JSON.parse(readFileSync(cacheFile, 'utf8')).entries ? Object.keys(JSON.parse(readFileSync(cacheFile, 'utf8')).entries).length : 0, total);
    const final = await partialIndex.build(big);
    assert.equal(final.encoded, 0);
    assert.equal(final.reused, total);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LocalEmbeddingEncoder：缺模型快速失败并可识别；禁用/未知档案/错误归一化', async () => {
  const dir = makeTmpDir();
  try {
    const encoder = new LocalEmbeddingEncoder({ modelDir: dir, retryCooldownMs: 50 });
    const initial = encoder.status();
    assert.equal(initial.state, 'idle');
    assert.equal(initial.degraded, false);
    assert.equal(initial.modelPresent, false);
    assert.equal(initial.dim, 0);
    assert.equal(initial.pooling, 'cls');
    assert.equal(initial.modelDir, resolve(dir));

    await assert.rejects(encoder.embed(['测试']), err => {
      assert.ok(err instanceof EmbeddingUnavailableError);
      assert.equal(err.code, 'MODEL_MISSING');
      assert.match(err.message, /model_int8\.onnx/);
      assert.match(err.message, /DSH_MEMORY_EMBEDDING_MODEL_DIR/);
      return true;
    });
    const degraded = encoder.status();
    assert.equal(degraded.state, 'degraded');
    assert.equal(degraded.degraded, true);
    assert.equal(degraded.lastError.code, 'MODEL_MISSING');
    // 永久失败快速返回且不重复加载（错误消息一致，耗时极短）
    const t0 = Date.now();
    await assert.rejects(encoder.warmup(), err => err.code === 'MODEL_MISSING');
    assert.ok(Date.now() - t0 < 50);
    assert.deepEqual(await encoder.embed([]), [], '空输入直接返回，不触发加载');

    const index = createSemanticIndex({ encoder, cacheFile: null });
    const outcome = await index.tryQuery(ENTRIES, '支付');
    assert.equal(outcome.ok, false);
    assert.equal(outcome.degraded, true);
    assert.equal(outcome.error.code, 'MODEL_MISSING');
    await assert.rejects(index.warmup(), err => err.code === 'MODEL_MISSING');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const disabled = new LocalEmbeddingEncoder({ disabled: true });
  const ds = disabled.status();
  assert.equal(ds.state, 'unconfigured');
  assert.equal(ds.degraded, true);
  assert.equal(ds.lastError.code, 'DISABLED');
  await assert.rejects(disabled.embed(['x']), err => err.code === 'DISABLED');
  await assert.rejects(disabled.warmup(), err => err.code === 'DISABLED');

  // 未知档案：构造时抛可识别错误
  assert.throws(() => new LocalEmbeddingEncoder({ profile: 'no-such-profile' }), err => err instanceof EmbeddingUnavailableError && err.code === 'LOAD_FAILED');

  // 档案解析与默认值
  assert.equal(DEFAULT_EMBEDDING_PROFILE, 'bge-m3-int8');
  assert.equal(resolveProfile(undefined, undefined).id, 'bge-m3-int8');
  for (const key of Object.keys(EMBEDDING_MODEL_PROFILES)) {
    const p = resolveProfile(key, undefined);
    assert.equal(p.id, key);
    assert.equal(p.modelFile, 'onnx/model_int8.onnx');
    assert.equal(p.license, 'MIT');
    assert.ok(p.batchSize >= 1 && p.maxTokens <= 512);
  }
  assert.equal(resolveProfile(undefined, 'D:/x/models/bge-small-zh-v1.5-int8').id, 'bge-small-zh-v1.5-int8');
  assert.equal(resolveProfile(undefined, 'D:/x/models/multilingual-e5-base-int8').id, 'multilingual-e5-base-int8');
  assert.equal(resolveProfile(undefined, 'D:/x/models/bge-m3-int8').id, 'bge-m3-int8');
  assert.equal(resolveProfile(undefined, 'D:/x/models/random-dir').id, 'bge-m3-int8');

  // 环境变量覆盖模型目录 / 禁用开关（测试后恢复）
  const saved = { dir: process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR, disabled: process.env.DSH_MEMORY_EMBEDDING_DISABLED };
  try {
    process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR = 'D:/tmp/custom-model-dir';
    const fromEnv = new LocalEmbeddingEncoder();
    assert.equal(fromEnv.modelDir, resolve('D:/tmp/custom-model-dir'));
    assert.equal(fromEnv.modelId, 'bge-m3-int8');
    process.env.DSH_MEMORY_EMBEDDING_DISABLED = '1';
    const envDisabled = new LocalEmbeddingEncoder();
    assert.equal(envDisabled.status().state, 'unconfigured');
    assert.equal(envDisabled.status().lastError.code, 'DISABLED');
  } finally {
    if (saved.dir === undefined) delete process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR; else process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR = saved.dir;
    if (saved.disabled === undefined) delete process.env.DSH_MEMORY_EMBEDDING_DISABLED; else process.env.DSH_MEMORY_EMBEDDING_DISABLED = saved.disabled;
  }

  // 错误归一化
  assert.equal(toEmbeddingError(new Error('out of memory')).code, 'RESOURCE');
  const abortErr = new Error('aborted'); abortErr.name = 'AbortError';
  assert.equal(toEmbeddingError(abortErr).code, 'ABORTED');
  assert.equal(toEmbeddingError(new Error('weird'), 'LOAD_FAILED').code, 'LOAD_FAILED');
  const typed = new EmbeddingUnavailableError('TIMEOUT', 't');
  assert.equal(toEmbeddingError(typed), typed);
  assert.equal(isEmbeddingUnavailableError(typed), true);
  assert.equal(isEmbeddingUnavailableError(new Error('x')), false);
});

test('文本与哈希工具：规范化、字段边界、内容变化哈希变化', () => {
  const entry = { id: 'x', topic: '  主题   一 ', summary: '摘要\n换行', tags: ['a', ' b ', ''], value: '正文不应出现' };
  const text = entryEmbeddingText(entry);
  assert.equal(text, '主题 一\n摘要 换行\na、b');
  assert.ok(!text.includes('正文不应出现'));
  assert.equal(entryEmbeddingText({ id: 'x', topic: 't', summary: 's' }), 't\ns');
  assert.equal(entryEmbeddingText({ id: 'x', topic: 't', summary: 's', tags: [] }), 't\ns');
  // 超长字段有界
  const long = entryEmbeddingText({ id: 'x', topic: '主'.repeat(500), summary: '摘'.repeat(5000), tags: Array.from({ length: 40 }, (_, i) => `tag${i}`) });
  assert.ok(long.split('\n')[0].length <= 240);
  assert.ok(long.split('\n')[1].length <= 1200);
  assert.ok(long.split('\n')[2].split('、').length <= 24);

  const h = entryContentHash('fake-v1', text);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(entryContentHash('fake-v1', text), h);
  assert.notEqual(entryContentHash('fake-v2', text), h, '模型变化必须改变哈希');
  assert.notEqual(entryContentHash('fake-v1', text + 'x'), h, '内容变化必须改变哈希');
  assert.deepEqual(
    entryEmbeddingText({ id: 'x', topic: '主题 一', summary: '摘要 换行', tags: ['a', 'b'] }),
    entryEmbeddingText({ id: 'x', topic: '主题 一', summary: '摘要 换行', tags: ['a', 'b'] }),
  );
});

test('默认单例与便利函数：getDefaultSemanticIndex 复用实例，reset 后重建；trySemanticQuery 安全降级', async () => {
  resetDefaultSemanticIndex();
  const fake = makeFakeEncoder();
  const created = getDefaultSemanticIndex({ encoder: fake, cacheFile: null });
  assert.equal(getDefaultSemanticIndex(), created);
  const viaHelper = await semanticQuery(ENTRIES, '咖啡', { topK: 1 });
  assert.equal(viaHelper[0].id, 'coffee');
  const ok = await trySemanticQuery(ENTRIES, '数据库', { topK: 1 });
  assert.equal(ok.ok, true);
  assert.equal(ok.candidates[0].id, 'db');
  resetDefaultSemanticIndex();
  const recreated = getDefaultSemanticIndex({ encoder: fake, cacheFile: null });
  assert.notEqual(recreated, created);
  resetDefaultSemanticIndex();
});
