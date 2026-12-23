// 2.6.0 本地语义向量：真实模型 smoke（模型存在时才跑；缺失自动 skip）。
// 默认模型：D:/ai/DSH/data/models/dsh-memory/bge-m3-int8（可用 DSH_MEMORY_EMBEDDING_MODEL_DIR 覆盖）。
// 全部为合成文本，不涉及真实记忆/查询。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const srcSemantic = resolve(here, '../src/core/semantic-index.ts');
const srcEmbedding = resolve(here, '../src/core/embedding.ts');
const semantic = await import(pathToFileURL(existsSync(srcSemantic) ? srcSemantic : resolve(here, '../dist/core/semantic-index.js')).href);
const embedding = await import(pathToFileURL(existsSync(srcEmbedding) ? srcEmbedding : resolve(here, '../dist/core/embedding.js')).href);
const { createSemanticIndex, entryEmbeddingText } = semantic;
const { LocalEmbeddingEncoder, DEFAULT_MODEL_ROOT, DEFAULT_EMBEDDING_PROFILE } = embedding;

const modelDir = process.env.DSH_MEMORY_EMBEDDING_MODEL_DIR?.trim() || join(DEFAULT_MODEL_ROOT, DEFAULT_EMBEDDING_PROFILE);
const modelReady = existsSync(join(modelDir, 'onnx', 'model_int8.onnx')) && existsSync(join(modelDir, 'tokenizer.json'));

const ENTRIES = [
  { id: 'payment', topic: '支付回调丢单排查', summary: '支付回调偶发丢单，根因是处理超时后没有幂等重试，修复方案是保留 idempotency key 并加补偿任务', tags: ['支付', '踩坑'], value: '不应被编码的正文' },
  { id: 'coffee', topic: '咖啡偏好', summary: '用户喝咖啡不加糖，喜欢冰美式，下午三点后不喝以免失眠', tags: ['生活', '偏好'] },
  { id: 'db', topic: '数据库选型', summary: '项目数据库确定使用 PostgreSQL 16，不使用 MySQL，迁移脚本放在 migrations 目录', tags: ['项目', '决策'] },
  { id: 'logs', topic: '日志脱敏要求', summary: '插件运行日志不能写入记忆正文、用户完整问题和密钥，只记录事件码、id 和耗时统计', tags: ['安全', '日志'] },
  { id: 'frontend', topic: '前端框架约定', summary: '前端统一使用 React 18 加 TypeScript 和 Vite，样式用 Tailwind CSS', tags: ['前端', '约定'] },
  { id: 'cat', topic: '宠物信息', summary: '用户养了一只橘猫叫团子，两岁半，对海鲜过敏只能吃鸡肉味的猫粮', tags: ['生活', '宠物'] },
];

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

test('真实模型 smoke：bge-m3-int8 本地加载、归一化向量、中文/中英/英文查询排序、阈值与磁盘缓存', { skip: modelReady ? false : `model not installed at ${modelDir}` }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-memory-embed-real-'));
  try {
    const cacheFile = join(dir, 'vectors.json');
    const index = createSemanticIndex({ modelDir, cacheFile });
    assert.ok(index.encoder instanceof LocalEmbeddingEncoder);
    const before = index.status();
    assert.equal(before.state, 'idle', '构造后尚未加载模型');
    assert.equal(before.model, 'bge-m3-int8');
    assert.equal(before.modelPresent, true);
    assert.equal(before.dim, 0);
    assert.equal(before.degraded, false);

    const tWarm = performance.now();
    const warmed = await index.warmup();
    const warmMs = performance.now() - tWarm;
    assert.equal(warmed.state, 'ready');
    assert.equal(warmed.dim, 1024);
    assert.equal(warmed.degraded, false);
    assert.equal(warmed.pooling, 'cls');
    assert.ok(typeof warmed.loadMs === 'number' && warmed.loadMs > 0);
    t.diagnostic(`warmup(load+first run) ${warmMs.toFixed(0)}ms, session load ${warmed.loadMs}ms`);

    // 向量归一化与批量顺序：两次编码一致
    const encoder = index.encoder;
    const [vCafe] = await encoder.embed(['咖啡不加糖 冰美式'], { kind: 'passage' });
    assert.equal(vCafe.length, 1024);
    let norm = 0; for (const x of vCafe) norm += x * x;
    assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-4, `向量应 L2 归一化，norm=${Math.sqrt(norm)}`);
    const sameLen = await encoder.embed(['咖啡不加糖 冰美式', '咖啡不加糖 冰美式'], { kind: 'passage' });
    assert.equal(sameLen.length, 2);
    assert.ok(cosine(vCafe, sameLen[0]) > 0.999999, '同长度批内同文本编码应一致');
    const batch = await encoder.embed(['咖啡不加糖 冰美式', '支付回调 idempotency key'], { kind: 'passage' });
    assert.equal(batch.length, 2);
    // int8 动态量化下批内 padding 会让同一文本的向量有约 1~2% 的余弦漂移（实测 0.9797），
    // 远小于不同主题之间的差距（0.34），不影响排序；同一批同长度则完全一致。
    assert.ok(cosine(vCafe, batch[0]) > 0.97, `批内 padding 漂移应在可接受范围，实际 ${cosine(vCafe, batch[0])}`);
    assert.ok(cosine(vCafe, batch[1]) < 0.8, '不同主题向量不应几乎相同');

    // 构建索引（6 条合成条目），之后再查询走缓存
    const tBuild = performance.now();
    const built = await index.build(ENTRIES);
    const buildMs = performance.now() - tBuild;
    assert.equal(built.total, 6);
    assert.equal(built.indexed, 6);
    assert.equal(built.encoded, 6);
    assert.equal(built.partial, false);
    t.diagnostic(`build 6 synthetic entries (cold cache) ${buildMs.toFixed(0)}ms (${(buildMs / 6).toFixed(1)}ms/entry)`);
    assert.equal(index.status().cache.memoryEntries, 6);
    assert.equal(index.status().cache.diskEntries, 6);

    const queries = [
      { text: '用户付了钱却没收到订单回调怎么办', target: 'payment', minSim: 0.5 },
      { text: '我下午喜欢喝什么饮料？', target: 'coffee', minSim: 0.5 },
      { text: 'What database does the backend project use?', target: 'db', minSim: 0.5 },
      { text: '写运行日志的时候哪些内容不能记进去？', target: 'logs', minSim: 0.5 },
      { text: '做网页界面用什么前端技术栈？', target: 'frontend', minSim: 0.5 },
      { text: '我家猫叫什么、吃什么猫粮？', target: 'cat', minSim: 0.5 },
    ];
    const latencies = [];
    for (const q of queries) {
      const t0 = performance.now();
      const result = await index.query(ENTRIES, q.text, { topK: 3, minSimilarity: 0.3 });
      latencies.push(performance.now() - t0);
      assert.ok(result.length >= 1, `查询应返回候选：${q.text}`);
      assert.equal(result[0].id, q.target, `「${q.text}」top1 应为 ${q.target}，实际 ${result[0].id} (${result[0].similarity.toFixed(3)})`);
      assert.ok(result[0].similarity >= q.minSim, `「${q.text}」top1 相似度 ${result[0].similarity.toFixed(3)} 应 >= ${q.minSim}`);
      for (let i = 1; i < result.length; i++) assert.ok(result[i - 1].score >= result[i].score);
      // 未提供 lexical 时不带该字段；提供后混合分符合公式
      assert.equal('lexical' in result[0], false);
    }
    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor((latencies.length - 1) * 0.5)];
    const p95 = latencies[Math.ceil((latencies.length - 1) * 0.95)];
    t.diagnostic(`query latency (n=${latencies.length}): p50 ${p50.toFixed(1)}ms, p95 ${p95.toFixed(1)}ms, max ${Math.max(...latencies).toFixed(1)}ms`);

    // 校准阈值：与记忆无关的合成负例，top1 原始相似度应低于 0.48；阈值过滤后为空
    for (const negative of ['写一个快速排序的 Python 实现', '推荐几部好看的科幻电影', '今天北京的天气怎么样']) {
      const top = await index.query(ENTRIES, negative, { topK: 1 });
      assert.ok(top.length === 1);
      assert.ok(top[0].similarity < 0.48, `负例「${negative}」top1 相似度 ${top[0].similarity.toFixed(3)} 应低于校准阈值 0.48`);
      const gated = await index.query(ENTRIES, negative, { topK: 3, minSimilarity: 0.48 });
      assert.deepEqual(gated, []);
    }

    // lexical 混合：原始 similarity 不变，score 按 (1-w)*sim + w*lexical
    const hybrid = await index.query(ENTRIES, '支付回调', { topK: 3, lexical: { payment: 0.25, cat: 2 } });
    const pay = hybrid.find(c => c.id === 'payment');
    assert.ok(pay);
    assert.equal(pay.lexical, 0.25);
    assert.ok(Math.abs(pay.score - (0.65 * pay.similarity + 0.35 * 0.25)) < 1e-6);
    const cat = hybrid.find(c => c.id === 'cat');
    if (cat) assert.equal(cat.lexical, 1);

    // 只读契约：查询不得改条目（freeze 后仍可查），缓存文件不含原文
    const frozen = ENTRIES.map(e => Object.freeze({ ...e, tags: Object.freeze([...e.tags]) }));
    const r = await index.query(frozen, '咖啡', { topK: 2 });
    assert.equal(r[0].id, 'coffee');
    const { readFileSync } = await import('node:fs');
    const raw = readFileSync(cacheFile, 'utf8');
    for (const e of ENTRIES) assert.ok(!raw.includes(e.summary), '缓存文件不得包含摘要原文');
    assert.ok(!raw.includes('不应被编码的正文'));

    // 新实例（新进程语义）读同一磁盘缓存：不再重编码条目，直接可查
    const index2 = createSemanticIndex({ modelDir, cacheFile });
    const t0 = performance.now();
    const warm2 = await index2.warmup();
    assert.equal(warm2.dim, 1024);
    const loadMs2 = performance.now() - t0;
    const t1 = performance.now();
    const r2 = await index2.query(ENTRIES, '我家猫叫什么、吃什么猫粮？', { topK: 2 });
    const q2Ms = performance.now() - t1;
    assert.equal(r2[0].id, 'cat');
    assert.equal(index2.status().cache.memoryEntries, 6);
    assert.equal(index2.status().cache.cacheLoaded, true);
    t.diagnostic(`second instance: load+warmup ${loadMs2.toFixed(0)}ms, first cached query ${q2Ms.toFixed(1)}ms`);
    await index.dispose();
    await index2.dispose();
    assert.equal(index.status().state, 'idle');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('真实模型：entryEmbeddingText 不含正文 value/reason；真实编码器不读取它们', { skip: modelReady ? false : `model not installed at ${modelDir}` }, async () => {
  for (const entry of ENTRIES) {
    const text = entryEmbeddingText(entry);
    assert.ok(!text.includes('不应被编码的正文'));
    assert.ok(text.startsWith(entry.topic));
  }
});
