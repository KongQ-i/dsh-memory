/**
 * M2 自动提取闭环回归（fix-write-autodedupe）：清洗口径、同 key 覆盖放行、写入结果适配、
 * 读失败不降级、合法空数组 vs 无法解析、水位驱逐后回读、.extract.json 原子写。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAutoExtractor } from '../dist/adapters/auto-extract.js';
import {
  dedupeAgainst, filterCandidates, parseExtractOutput, parseExtractOutputStrict,
  sanitizeWritableText, toRememberCandidate,
} from '../dist/core/extract-rules.js';
import { resolveConfig } from '../dist/config.js';
import { readInbox } from '../dist/storage/inbox.js';
import { rememberCandidate } from '../dist/storage/remember.js';

const NOW = '2026-11-22T06:00:00.000Z';
const LIMITS = { maxCandidates: 20, minSummaryChars: 4, maxSummaryChars: 300 };

function message(id, role, text, kind = role === 'user' ? 'user' : 'model') {
  return { id, role, content: [{ type: 'text', text }], source: { kind } };
}

function rmReply(topic, summary) {
  return JSON.stringify([{ topic, summary, tags: ['约定'], confidence: '高', reason: '用户明确要求' }]);
}

function fakeLlm(behavior) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        const out = await behavior(calls.length, options);
        if (out instanceof Error) throw out;
        if (typeof out === 'string') yield { type: 'text-delta', index: 0, text: out };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

function makeExtractor(root, overrides = {}) {
  const { config, ...rest } = overrides;
  const warnings = [];
  return createAutoExtractor({
    root,
    config: { extract_idle_minutes: 10, extract_min_messages: 2, auto_confirm: true, ...(config ?? {}) },
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => NOW,
    log: { debug() {}, info() {}, warn(m, d) { warnings.push([m, d]); }, error() {} },
    ...rest,
  });
}

async function tempDir(prefix = 'dsh-fix-write-') {
  return mkdtemp(join(tmpdir(), prefix));
}

const BATCH = [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好的，以后都用中文')];

test('M2 写入闭环：同 key 更新走 updated（真实 id），不重复建条目，读 INDEX 真生效', async () => {
  const root = await tempDir();
  try {
    const reply = (topic, summary) => fakeLlm(() => rmReply(topic, summary));
    const first = makeExtractor(root, { llm: reply('回复语言', '以后回复一律使用中文') });
    const outcome = await rememberCandidate(root, toRememberCandidate({
      topic: '回复语言', summary: '以后回复一律使用中文', tags: ['约定'], confidence: '高', reason: '',
    }), { now: NOW, runId: 'seed-1', config: resolveConfig() });
    assert.equal(outcome.kind, 'created');
    assert.ok(outcome.id);
    first.recordBatch('s1', BATCH);
    // 同 key 同值：dedupeAgainst 直接跳过，不进 saveCandidate，不重复创建
    const same = await first.extractSession('s1', { force: true });
    assert.equal(same.saved, 0);
    assert.equal(same.candidates, 0);
    first.dispose();
    const indexBefore = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.equal((indexBefore.match(/m-[0-9a-f]+ \|/g) ?? []).length, 1, '应仍只有一条记忆');

    // 同 key 不同值：放行给写入侧按最新覆盖
    const second = makeExtractor(root, { llm: reply('回复语言', '以后回复一律使用英文版'), saveCandidate: async c => { const r = await rememberCandidate(root, c, { now: NOW, runId: 'r-' + Math.random(), config: resolveConfig() }); return r; } });
    second.recordBatch('s1', BATCH.map((m, i) => ({ ...m, id: `${m.id}-new` })));
    const changed = await second.extractSession('s1', { force: true });
    assert.equal(changed.saved, 1, '同 key 不同值必须放行并记为 saved');
    assert.equal(changed.error, undefined);
    second.dispose();
    const indexAfter = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(indexAfter.includes('英文版'), 'INDEX 应更新为新值');
    assert.ok(!indexAfter.includes('以后回复一律使用中文'), '旧摘要应被覆盖');
    assert.equal((indexAfter.match(/m-[0-9a-f]+ \|/g) ?? []).length, 1, '覆盖后仍只有一条记忆');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2 写入闭环：auto_confirm 首写即 created；再次同值 skip；改值 updated（真实 id）', async () => {
  const root = await tempDir();
  try {
    const saved = [];
    const extractor = makeExtractor(root, {
      llm: fakeLlm(n => rmReply('回复语言', n === 1 ? '以后回复一律使用中文' : n === 2 ? '以后回复一律使用中文' : '以后回复一律使用英语')),
      saveCandidate: async candidate => {
        const outcome = await rememberCandidate(root, candidate, { now: NOW, runId: `r-${Math.random()}`, config: resolveConfig() });
        saved.push(outcome);
        return outcome;
      },
    });
    extractor.recordBatch('s1', BATCH);
    const first = await extractor.extractSession('s1', { force: true });
    assert.equal(first.saved, 1);
    assert.equal(saved[0].kind, 'created');
    const id = saved[0].id;
    assert.ok(id);

    // 同值再次来（另一会话，新消息绕过水位）：dedupe 跳过，不调 saveCandidate
    extractor.recordBatch('s1-again', [message('u2', 'user', '还是中文'), message('a2', 'assistant', '好')]);
    const again = await extractor.extractSession('s1-again', { force: true });
    assert.equal(again.candidates, 0, '同 key 同值应被去重，不进入写入');
    assert.equal(again.saved ?? 0, 0);
    assert.equal(saved.length, 1);

    // 改值：第二次写返回 updated 且带真实 id
    extractor.recordBatch('s2', [message('u3', 'user', '改为英语'), message('a3', 'assistant', '好')]);
    const updated = await extractor.extractSession('s2', { force: true });
    assert.equal(updated.saved, 1);
    assert.equal(saved[1].kind, 'updated');
    assert.equal(saved[1].id, id, 'updated 应带被更新条目的真实 id');
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2 outcome 分类：created/updated 计 saved；duplicate/deferred 计 skipped；rejected(pending_full) 保持缓冲重试', async () => {
  const root = await tempDir();
  try {
    const extractor = makeExtractor(root, {
      llm: fakeLlm(() => JSON.stringify([
        { topic: '主题甲', summary: '第一条足够长的摘要内容', tags: ['约定'], confidence: '高' },
        { topic: '主题乙', summary: '第二条足够长的摘要内容', tags: ['约定'], confidence: '高' },
      ])),
      saveCandidate: async candidate => {
        if (candidate.key === '主题甲') return { kind: 'created', id: 'm-1' };
        return { kind: 'updated', id: 'm-2' };
      },
    });
    extractor.recordBatch('s1', BATCH);
    const r1 = await extractor.extractSession('s1', { force: true });
    assert.equal(r1.saved, 2, 'created 与 updated 都计 saved');
    assert.equal(extractor.status().find(item => item.sessionId === 's1').watermark, 'a1');
    // 第二轮（另一个会话）两条候选都计 saved：updated 与 created 都算落盘成功
    extractor.recordBatch('s1-u', [message('u11', 'user', '更新一条'), message('a11', 'assistant', '好的')]);
    const r2 = await extractor.extractSession('s1-u', { force: true });
    assert.equal(r2.saved, 2, '重复轮次：updated 与 created 都计 saved');
    assert.equal(extractor.status().find(item => item.sessionId === 's1-u').watermark, 'a11');
    // duplicate/deferred 计跳过、不阻断后续候选（见下一个用例）

    // rejected：无论后面还有没有候选，本次写入失败、保留缓冲、不推进水位、不消耗模型失败上限
    let rejects = 3;
    let rejectCalls = 0;
    const extractor2 = makeExtractor(root, {
      llm: fakeLlm(() => rmReply('同步节奏', '每周五同步一次项目进度')),
      saveCandidate: async () => {
        rejectCalls += 1;
        if (rejects > 0) { rejects -= 1; return { kind: 'rejected', id: null }; }
        return { kind: 'created', id: 'm-9' };
      },
    });
    extractor2.recordBatch('s2', [message('u1', 'user', '每周五同步'), message('a1', 'assistant', '收到')]);
    for (let i = 0; i < 3; i += 1) {
      const r = await extractor2.extractSession('s2', { force: true });
      assert.equal(r.error, true, `第 ${i + 1} 次 rejected 应返回 error`);
      assert.equal(r.saved, 0);
      assert.equal(extractor2.status()[0].buffered, 2, 'rejected 后缓冲必须保留');
      assert.equal(extractor2.status()[0].watermark, null, 'rejected 后不得推进水位');
    }
    const ok = await extractor2.extractSession('s2', { force: true });
    assert.equal(ok.saved, 1);
    assert.equal(ok.error, undefined);
    assert.equal(extractor2.status()[0].buffered, 0);
    assert.equal(extractor2.status()[0].watermark, 'a1');
    assert.equal(rejectCalls, 4, '前 3 次 rejected 保持缓冲重试、第 4 次成功，共 4 次调用');
    extractor.dispose();
    extractor2.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2 outcome 分类：deferred/duplicate 不阻断后续候选，且整轮正常 commit', async () => {
  const root = await tempDir();
  try {
    const seen = [];
    const extractor = makeExtractor(root, {
      llm: fakeLlm(() => JSON.stringify([
        { topic: '主题甲', summary: '第一条足够长的摘要内容', tags: ['a'], confidence: '高' },
        { topic: '主题乙', summary: '第二条足够长的摘要内容', tags: ['a'], confidence: '高' },
      ])),
      saveCandidate: async candidate => {
        seen.push(candidate.key);
        return candidate.key === '主题甲' ? { kind: 'deferred', id: null } : { kind: 'duplicate', id: null };
      },
    });
    extractor.recordBatch('s1', BATCH);
    const r = await extractor.extractSession('s1', { force: true });
    assert.equal(r.error, undefined);
    assert.equal(r.saved, 0);
    assert.equal(r.candidates, 2);
    assert.deepEqual(seen, ['主题甲', '主题乙'], 'duplicate/deferred 不应 break，后续候选照常处理');
    assert.equal(extractor.status()[0].watermark, 'a1', '非 rejected 的结果应正常 commit');
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2 读失败：INDEX.md 读失败（目录占位/坏行）不当作空库继续写，保留缓冲重试且不耗 3 次上限', async () => {
  const root = await tempDir();
  try {
    const saved = [];
    const extractor = makeExtractor(root, {
      llm: fakeLlm(() => rmReply('回复语言', '以后回复一律使用中文')),
      saveCandidate: async candidate => { saved.push(candidate); return { kind: 'created', id: 'm-1' }; },
    });
    extractor.recordBatch('s1', BATCH);
    // 先做 4 轮失败：INDEX.md 被占成目录 → readIndex 抛错（不是 ENOENT）
    await mkdir(join(root, 'INDEX.md'), { recursive: true });
    for (let i = 0; i < 4; i += 1) {
      const r = await extractor.extractSession('s1', { force: true });
      assert.equal(r.error, true, `第 ${i + 1} 轮读失败应返回 error`);
      assert.equal(r.saved, undefined);
      assert.equal(saved.length, 0, '读失败期间不得调用写入');
      const st = extractor.status()[0];
      assert.equal(st.buffered, 2, '读失败必须保留缓冲');
      assert.equal(st.activity, 2, '读失败必须保留 activity');
      assert.equal(st.watermark, null, '读失败不得推进水位');
    }
    // 修复读取条件：恢复 INDEX.md 为坏内容/移除目录后重试成功
    await rm(join(root, 'INDEX.md'), { recursive: true, force: true });
    const ok = await extractor.extractSession('s1', { force: true });
    assert.equal(ok.saved, 1, '修复后应重试成功');
    assert.equal(saved.length, 1);
    assert.equal(extractor.status()[0].watermark, 'a1');
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2 读失败：inbox.md 文档损坏不当作空，保留缓冲、不写、不推进水位', async () => {
  const root = await tempDir();
  try {
    await writeFile(join(root, 'inbox.md'), 'not-json\n', 'utf8');
    let calls = 0;
    let warns = 0;
    const extractor = makeExtractor(root, {
      llm: fakeLlm(() => { calls += 1; return rmReply('回复语言', '以后回复一律使用中文'); }),
      log: { debug() {}, info() {}, warn() { warns += 1; }, error() {} },
      saveCandidate: async () => ({ kind: 'created', id: 'm-1' }),
    });
    extractor.recordBatch('s1', BATCH);
    for (let i = 0; i < 4; i += 1) {
      const r = await extractor.extractSession('s1', { force: true });
      assert.equal(r.error, true, `第 ${i + 1} 轮坏 inbox 应返回 error`);
      assert.equal(extractor.status()[0].buffered, 2);
      assert.equal(extractor.status()[0].watermark, null);
    }
    assert.equal(warns, 4, '每次读失败都应告警');
    assert.ok(calls >= 1);
    // 在坏 inbox 期间不得写正式库
    assert.equal(extractor.status()[0].watermark, null);
    await rm(join(root, 'inbox.md'));
    const ok = await extractor.extractSession('s1', { force: true });
    assert.equal(ok.saved, 1);
    assert.equal(extractor.status()[0].watermark, 'a1');
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2 清洗口径：dedupeAgainst 比较 sanitize 后的最终 key/value（toRememberCandidate 同口径）', () => {
  const normalize = raw => {
    const final = toRememberCandidate(raw);
    return { topic: final.key, summary: final.value };
  };
  // 旧库存的是最终形态（写入侧 sanitize 过的）；候选是模型原始输出
  const existing = [normalize({
    topic: '回复语言]', summary: '以后\n回复一律使用中文', tags: ['a'], confidence: '高',
  })];
  assert.equal(existing[0].topic, '回复语言］');
  assert.equal(existing[0].summary, '以后 回复一律使用中文');

  // 原始 topic 带右方括号、摘要带换行和保留序列：sanitize 后与库内完全一致 → 视为重复
  const rawSame = filterCandidates([{
    topic: '回复语言]', summary: '以后\n回复一律使用中文  ——  约定', tags: [], confidence: '高',
  }], LIMITS)[0];
  const finalSame = sanitizeWritableText(rawSame.summary);
  assert.ok(finalSame.startsWith('以后 回复一律使用中文'));
  const deduped = dedupeAgainst([{ ...rawSame, summary: existing[0].summary }], existing);
  assert.equal(deduped.length, 0, '清洗后同 key 同值应被去重');

  // 原始 summary 经 sanitize 后才等于库存摘要（带换行/右方括号）：也必须判重
  const rawNeedsClean = [{ ...rawSame, summary: '以后\n回复一律使用中文  —— 约定' }];
  const expectFinal = toRememberCandidate(rawNeedsClean[0]);
  assert.equal(expectFinal.key, '回复语言］');
  assert.equal(expectFinal.value, '以后 回复一律使用中文 — 约定');
  const existingClean = [{ topic: expectFinal.key, summary: expectFinal.value }];
  assert.equal(dedupeAgainst(rawNeedsClean, existingClean).length, 0, '必须按 sanitize 后的最终值判重，而不是 raw 值');

  // 同一个清洗后的 key 但不同值：即使摘要包含库存摘要，也必须放行（D1）
  const rawUpdate = [{ ...rawSame, summary: '以后 回复一律使用中文就行，其他场景随意' }];
  const kept = dedupeAgainst(rawUpdate, existing);
  assert.equal(kept.length, 1, '同最终 key 不同值放行');
  // 不同 key 但摘要包含库存摘要：跳过
  const otherKey = [{ topic: '语言偏好', summary: '以后 回复一律使用中文' }];
  assert.equal(dedupeAgainst(otherKey, existing).length, 0, '不同 key 摘要包含应跳过');
});

test('M2 清洗口径：筛选阶段批内判重也用 sanitize 后的最终 key', () => {
  const kept = filterCandidates([
    { topic: '偏好]', summary: '第一条足够长的摘要内容', tags: [], confidence: '高' },
    { topic: '偏好］', summary: '第二条完全不同的摘要内容', tags: [], confidence: '高' },
  ], LIMITS);
  assert.equal(kept.length, 1, '两条清洗后 key 相同（] → ］）应只保留第一条');
});

test('L4：parseExtractOutput 容忍 [注]/[完] 等方括号说明与围栏', () => {
  const body = '[{"topic":"语言","summary":"回复一律用中文","tags":["约定"],"confidence":"高"}]';
  const cases = [
    body,
    `[注] 以下是要记的：\n\`\`\`json\n${body}\n\`\`\`\n[完]`,
    `[注]\n${body}\n[完]`,
    `好的，结果如下：\n${body}\n以上。`,
    `\`\`\`JSON\n${body}\n\`\`\``,
    `\`\`\`\n${body}\n\`\`\``,
    `说明 [重要] 内容：${body} [完]`,
  ];
  for (const text of cases) {
    const out = parseExtractOutput(text);
    assert.equal(out.length, 1, `应解析出一条：${JSON.stringify(text.slice(0, 40))}`);
    assert.equal(out[0].topic, '语言');
  }
});

test('L4：多个候选数组片段优先解析合法 JSON 数组（取元素最多/含候选对象的）', () => {
  const one = '[{"topic":"a","summary":"aaaaaaaa"}]';
  const two = '[{"topic":"a","summary":"aaaaaaaa"},{"topic":"b","summary":"bbbbbbbb"}]';
  // 先出现一个短的合法数组（可能是示例），后面是真正的候选数组
  assert.equal(parseExtractOutput(`[示例] ${one}\n[结果]\n${two}`).length, 2);
  assert.equal(parseExtractOutput(`${one}\n${two}`).length, 2);
  assert.equal(parseExtractOutput(`${two}\n${one}`).length, 2);
  // 非候选数组（字符串桶）不与候选数组竞争
  const strings = '["a","b","c","d","e","f","g","h","i","j"]';
  const out = parseExtractOutput(`${strings}\n${one}`);
  assert.equal(out.length, 1);
  assert.equal(out[0].topic, 'a');
  // 截断的坏片段混在前面不影响后面合法的
  assert.equal(parseExtractOutput(`[{"topic":broken ... ${two}`).length, 2);
  // 嵌套数组里夹着的非对象子数组不冒充候选；候选对象仍从合法数组中取出（这里取内层 1 条）
  assert.equal(parseExtractOutput(`[[{"topic":"a","summary":"aaaaaaaa"}],[{"topic":"b","summary":"bbbbbbbb"}]]`).length, 1);
  // 字符串里的方括号与转义引号不干扰
  const tricky = '[{"topic":"x","summary":"方括号 [注] 与引号 \\" ] 以及 \\\\ 反斜杠"}]';
  const trickyOut = parseExtractOutput(`[注] ${tricky} [完]`);
  assert.equal(trickyOut.length, 1);
  assert.ok(trickyOut[0].summary.includes('[注]'));
});

test('L4：坏输入返回空且不抛错；区分合法空数组 [] 与无法解析', () => {
  for (const bad of ['not json', '[{"topic":', '{"topic":"a","summary":"bbbbbbbb"}', '', '   ', null, undefined, 42, '```json\n[{"topic":', '[注] 没有内容 [完]']) {
    assert.doesNotThrow(() => parseExtractOutput(bad));
    assert.deepEqual(parseExtractOutput(bad), []);
  }
  assert.deepEqual(parseExtractOutputStrict('[]'), { ok: true, items: [] });
  assert.deepEqual(parseExtractOutputStrict('没有值得记的内容'), { ok: false, items: [] });
  assert.deepEqual(parseExtractOutputStrict('[{"topic":'), { ok: false, items: [] });
  assert.deepEqual(parseExtractOutputStrict('```json\n[]\n```'), { ok: true, items: [] });
  // 只含非对象元素的合法数组：ok（是合法数组），但无候选
  assert.equal(parseExtractOutputStrict('["x", 1, null]').ok, true);
  assert.deepEqual(parseExtractOutputStrict('["x", 1, null]').items, []);
  // 超长畸形输入不拖死主线程（有限尝试）
  const pathological = '['.repeat(20000);
  const t0 = Date.now();
  assert.deepEqual(parseExtractOutput(pathological), []);
  assert.ok(Date.now() - t0 < 2000, '病态输入应快速返回');
});

test('L4：模型输出非法时保留缓冲，3 次后才放弃并推进水位（与合法空数组不同）', async () => {
  const root = await tempDir();
  try {
    const warnings = [];
    let n = 0;
    const extractor = makeExtractor(root, {
      llm: fakeLlm(() => { n += 1; return '抱歉，我没法给出 JSON。'; }),
      log: { debug() {}, info() {}, warn(m) { warnings.push(m); }, error() {} },
    });
    extractor.recordBatch('s1', BATCH);
    const r1 = await extractor.extractSession('s1', { force: true });
    assert.equal(r1.skipped, 'invalid-output');
    assert.equal(extractor.status()[0].buffered, 2, '解析失败不推进水位，保留缓冲');
    assert.equal(extractor.status()[0].watermark, null);
    const r2 = await extractor.extractSession('s1', { force: true });
    assert.equal(r2.skipped, 'invalid-output');
    assert.equal(extractor.status()[0].buffered, 2);
    const r3 = await extractor.extractSession('s1', { force: true });
    assert.equal(r3.skipped, 'invalid-output');
    assert.equal(extractor.status()[0].buffered, 0, '第 3 次放弃本轮，清缓冲');
    assert.equal(extractor.status()[0].watermark, 'a1', '放弃时才推进水位');
    const after = await extractor.extractSession('s1', { force: true });
    assert.equal(after.skipped, 'too-few');
    assert.equal(n, 3, '放弃后不再烧模型调用');
    assert.ok(warnings.length >= 3);
    extractor.dispose();

    // 合法空数组 []：正常完成并推进水位
    const root2 = await tempDir();
    try {
      const ok = makeExtractor(root2, { llm: fakeLlm(() => '[]') });
      ok.recordBatch('s1', BATCH);
      const empty = await ok.extractSession('s1', { force: true });
      assert.equal(empty.error, undefined);
      assert.equal(empty.saved, 0);
      assert.equal(empty.candidates, 0);
      assert.equal(ok.status()[0].watermark, 'a1', '合法空数组应推进水位');
      assert.equal(ok.status()[0].buffered, 0);
      ok.dispose();
    }
    finally {
      await rm(root2, { recursive: true, force: true });
    }
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L4：被 max-tokens 截断的有正文输出同样保留缓冲、3 次放弃、期间不推进水位', async () => {
  const root = await tempDir();
  try {
    let calls = 0;
    const llm = {
      stream() {
        calls += 1;
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '[{"topic":"语言","summary":"回复一律用中文"' };
          yield { type: 'finish', reason: { kind: 'max-tokens' } };
        })();
      },
    };
    const extractor = makeExtractor(root, { llm });
    extractor.recordBatch('s1', BATCH);
    for (let i = 0; i < 2; i += 1) {
      const [r] = await extractor.flush({ force: true });
      assert.equal(r.skipped, 'truncated');
      assert.equal(extractor.status()[0].buffered, 2);
      assert.equal(extractor.status()[0].watermark, null);
    }
    const r3 = await extractor.extractSession('s1', { force: true });
    assert.equal(r3.skipped, 'truncated');
    assert.equal(extractor.status()[0].buffered, 0);
    assert.equal(extractor.status()[0].watermark, 'a1');
    await extractor.flush({ force: true });
    assert.equal(calls, 3);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L4：会话表 >50 驱逐后旧会话重现，从盘上最新水位取而不是启动旧快照', async () => {
  const root = await tempDir();
  try {
    // 启动快照：s0 的水位是旧的 old-0
    await writeFile(join(root, '.extract.json'), JSON.stringify({
      sessions: { s0: { watermark: 'old-0', lastExtractAt: NOW } },
    }), 'utf8');
    const extractor = makeExtractor(root, { llm: fakeLlm(() => '[]') });
    // 启动后盘上 s0 的水位被另一实例推进到 new-0
    await writeFile(join(root, '.extract.json'), JSON.stringify({
      sessions: { s0: { watermark: 'new-0', lastExtractAt: NOW } },
    }), 'utf8');
    // 塞入 51 个新会话，把 s0（启动前就存在的唯一会话）挤出内存表
    for (let i = 12; i <= 62; i += 1) {
      extractor.record('s' + i + 'x', message('x' + i, 'user', '随便聊一句'));
      extractor.record('s' + i + 'x', message('y' + i, 'assistant', '好的'));
    }
    assert.ok(!extractor.status().some(item => item.sessionId === 's0'), 's0 应已被驱逐');
    // 旧会话重现：历史里带 old-0 和 new-0 两条
    extractor.recordBatch('s0', [
      message('old-0', 'user', '旧消息一'),
      message('new-0', 'assistant', '旧消息二'),
      message('msg-after', 'user', '水位之后的新消息'),
    ]);
    const st = extractor.status().find(item => item.sessionId === 's0');
    assert.equal(st.watermark, 'new-0', '驱逐后重现应从盘上取最新水位 new-0');
    assert.equal(st.buffered, 1, '只应缓冲新水位之后的一条消息');
    assert.equal(st.activity, 1);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L4：.extract.json 原子写：不留临时文件、替换旧文件，内容完整可解析', async () => {
  const root = await tempDir();
  try {
    const a = makeExtractor(root, { llm: fakeLlm(() => '[]') });
    a.recordBatch('s1', BATCH);
    await a.extractSession('s1', { force: true });
    const state = JSON.parse(await readFile(join(root, '.extract.json'), 'utf8'));
    assert.equal(state.sessions.s1.watermark, 'a1');
    const files = await readdir(root);
    assert.equal(files.filter(name => name.endsWith('.tmp')).length, 0, '不应残留临时文件');
    assert.equal(files.filter(name => name.startsWith('.extract.json')).join(','), '.extract.json', '只应有一个状态文件');
    a.dispose();
    const state2 = JSON.parse(await readFile(join(root, '.extract.json'), 'utf8'));
    assert.equal(state2.sessions.s1.watermark, 'a1');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M2 inbox 模式：入 inbox 的候选也按写入口径清洗（键值替换保留序列）', async () => {
  const root = await tempDir();
  try {
    const extractor = makeExtractor(root, {
      config: { auto_confirm: false },
      llm: fakeLlm(() => JSON.stringify([{
        topic: '格式]', summary: '回复时  |  不要用竖线，保持简洁明了', tags: ['约定', '风格', '回复'], confidence: '高',
      }])),
    });
    extractor.recordBatch('s1', BATCH);
    const r = await extractor.extractSession('s1', { force: true });
    assert.equal(r.written, 1);
    const entries = await readInbox(root);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].topic, '格式］');
    assert.ok(entries[0].summary.includes(' / '));
    assert.ok(!entries[0].summary.includes(' | '));
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});
