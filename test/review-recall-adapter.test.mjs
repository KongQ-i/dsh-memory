/**
 * 召回适配层回归（2.2.1，方案 B）：
 *   - B1：pre-step 查询同时含本轮 claimed 真实用户消息与 deriveMessages() 里的真实历史，
 *     排除一切插件注入/系统/工具来源，去重，deriveMessages 缺失或失败时回退；
 *   - B11：超长消息保留首尾 + 总预算，当前优先、历史旧→新，不切坏代理对；
 *   - B6 自动侧：harness 不再按乘时间系数后的 score 二次过滤、不再重排，只按共享入口
 *     （selectRecall）返回的最终顺序做行数 / token 预算与重复 id 跳过；
 *   - B4：session/event 两参签名 (session, event)；admitted 在契约被真实提交事件证实前
 *     走降级 injected（宿主不发事件不会零命中），证实后只认提交事件写 confirmed
 *     （B12 精确口径），首条事件只对账不双记、重复事件按 receipt 去重；非召回事件/畸形
 *     载荷不确认契约；ctx.on 抛错时回退纯 injected；
 *   - 真实接线：经 recall-source 的 `apply` 装配完整插件，对临时库（不碰真实库）做注入 +
 *     命中分片落盘回归。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHarnessRecallPlugin, readAdmittedRecall } from '../dist/adapters/harness.js';
import {
  apply, createFileRecall, createFileRecallPlugin, createProvisionalInjections,
  rememberProvisional, takeProvisional,
} from '../dist/adapters/recall-source.js';
import { acknowledgeAdmittedRecallEvent, recordAdmittedRecallEvent } from '../dist/adapters/hit-recorder.js';
import { resolveConfig } from '../dist/config.js';
import { serializeIndexTable } from '../dist/storage/format.js';
import { hitHourKey, listHitShards, readHitShard } from '../dist/storage/hits.js';
import { readReceipts } from '../dist/storage/receipts.js';
import { safeSessionId } from '../dist/security/policy.js';

const NOW_MS = Date.now();
const NOW_ISO = new Date(NOW_MS).toISOString();
const SIGNAL = new AbortController().signal;

// ---------------------------------------------------------------- 测试夹具

function userMsg(text, id, source = { kind: 'user' }) {
  return { id, role: 'user', source, content: [{ type: 'text', text }] };
}

function syntheticMsg(sourceKind, text, id) {
  return { id, role: 'user', source: { kind: sourceKind }, content: [{ type: 'text', text }] };
}

function assistantMsg(text, id, source = { kind: 'model', provider: 'p', model: 'm' }, extraBlocks = []) {
  return {
    id,
    role: 'assistant',
    source,
    content: [
      { type: 'reasoning', text: 'REASONING_SHOULD_NOT_LEAK' },
      ...extraBlocks,
      { type: 'text', text },
    ],
  };
}

function match(id, score, extra = {}) {
  return {
    id,
    topic: `主题${id}`,
    summary: `摘要${id}`,
    tags: [id],
    strength: 0.9,
    match: 'exact',
    score,
    clue: 'normal',
    ...extra,
  };
}

/** 挂载 createHarnessRecallPlugin 并拿到 agent/pre-step 处理器。 */
function mountHarness(options) {
  return mountPluginObject(createHarnessRecallPlugin(options));
}

function mountPluginObject(plugin) {
  let handler = null;
  plugin.apply({
    effect(factory) { factory(); },
    on(event, fn) { if (event === 'agent/pre-step') handler = fn; },
  });
  assert.equal(typeof handler, 'function', '必须注册 agent/pre-step');
  return handler;
}

/** 按真实 pre-step 形状驱动 harness：decision.messages 只是 claimed（+可能注入快照），历史在 session。 */
async function runPreStep(handler, { messages, derive, sessionId = 'session-adapter', decision, signal = SIGNAL }) {
  const session = { id: sessionId };
  if (derive !== undefined) session.deriveMessages = derive;
  const resolved = decision ?? { kind: 'enter', messages };
  const output = await handler(
    { agent: { session }, signal },
    async () => resolved,
  );
  return { output, session };
}

function indexEntry(overrides = {}) {
  return {
    id: 'm-rec00000001',
    file: 'facts.md',
    zone: 'hot',
    tags: ['记忆召回'],
    lastReinforcedAt: NOW_ISO,
    rep: 0,
    confidence: '高',
    pin: false,
    fadeCandidateAt: null,
    fadedAt: null,
    createdAt: NOW_ISO,
    topic: '记忆召回排序修复',
    summary: '召回按 IDF 加权并区分当前与历史',
    ...overrides,
  };
}

async function withRoot(fn, entries) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-adapter-'));
  try {
    const rows = entries ?? [
      indexEntry(),
      indexEntry({
        id: 'm-other0000002',
        tags: ['发布方式'],
        topic: '发布流程',
        summary: '发布走灰度并保留回滚方案',
      }),
    ];
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(rows), 'utf8');
    return await fn(root);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function allHits(root, sessionId) {
  const session = safeSessionId(sessionId);
  const hours = await listHitShards(root, session);
  const hits = [];
  for (const hour of hours)
    hits.push(...await readHitShard(root, session, hour));
  return hits;
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate())
      return;
    if (Date.now() > deadline)
      throw new Error(`等待超时：${label}`);
    await sleep(15);
  }
}

/**
 * 模拟宿主装配 `dsh-memory/recall` 行：ctx.plugin 捕获插件，ctx.on 捕获 session 事件监听。
 * rejectEvents=true 模拟宿主拒绝事件订阅（ctx.on 抛错）。
 */
function mountApply(root, config = {}, options = {}) {
  const listeners = new Map();
  const registered = [];
  const ctx = {
    plugin(plugin) { registered.push(plugin); return plugin; },
    on(name, handler) {
      if (options.rejectEvents)
        throw new Error('INACTIVE_EFFECT');
      const list = listeners.get(name) ?? [];
      list.push(handler);
      listeners.set(name, list);
      return () => {
        const current = listeners.get(name) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
        return true;
      };
    },
  };
  apply(ctx, { memory_root: root, ...config });
  assert.equal(registered.length, 1, 'recall-source apply 应注册一个召回插件');
  const plugin = registered[0];
  let preStep = null;
  plugin.apply({
    effect(factory) { factory(); },
    on(event, fn) { if (event === 'agent/pre-step') preStep = fn; },
  });
  assert.equal(typeof preStep, 'function', '插件应注册 agent/pre-step');
  const emit = (name, ...args) => {
    for (const handler of listeners.get(name) ?? [])
      handler(...args);
  };
  return { plugin, preStep, listeners, emit };
}

function commitEventOf(message, seq, type = 'user/message', surfaceOp = 'append') {
  return { type, surfaceOp, seq, time: Date.now(), data: message };
}

// ================================================================ B1：真实多轮上下文

test('B1：claimed 只有当前消息时从 deriveMessages 取真实历史，排除注入/系统/tool 来源', async () => {
  const calls = [];
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async (request) => { calls.push(request); return []; },
  });
  const history = [
    { id: 'h-sys', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'SYSTEM_LEAK' }] },
    { id: 'h-dev', role: 'developer', source: { kind: 'user' }, content: [{ type: 'text', text: 'DEVELOPER_LEAK' }] },
    userMsg('帮我检查记忆插件的召回排序', 'h-user'),
    syntheticMsg('runtime-context', 'RUNTIME_LEAK', 'h-runtime'),
    syntheticMsg('dsh-memory-recall', 'MEMORY_RECALL_LEAK', 'h-memory'),
    syntheticMsg('agent-instructions', 'INSTR_LEAK', 'h-instr'),
    syntheticMsg('skill-catalog', 'SKILL_CATALOG_LEAK', 'h-skill'),
    syntheticMsg('time-context', 'TIME_LEAK', 'h-time'),
    syntheticMsg('ptc-mode', 'PTC_LEAK', 'h-ptc'),
    syntheticMsg('compact-checkpoint', 'COMPACT_LEAK', 'h-compact'),
    syntheticMsg('runtime-relay', 'UNKNOWN_SOURCE_LEAK', 'h-unknown'),
    assistantMsg('上一轮助手：召回应按 IDF 加权', 'h-assistant'),
    { id: 'h-tool', role: 'tool', source: { kind: 'tool', callId: 'call-1' }, content: [{ type: 'text', text: 'TOOL_LEAK' }] },
    { id: 'h-foreign-assistant', role: 'assistant', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'FOREIGN_ASSISTANT_LEAK' }] },
    { id: 'h-toolcall-only', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 't1', name: 'x', arguments: '{}' }] },
  ];
  // 真实形状：claimed 只有当前用户消息；默认 decision 额外带 runtime-context 快照。
  const messages = [userMsg('继续', 'c-current'), syntheticMsg('runtime-context', 'RUNTIME_SNAPSHOT', 'snap-1')];
  await runPreStep(handler, { messages, derive: () => history, sessionId: 'session-b1' });
  assert.equal(calls.length, 1, '应触发一次召回');
  const request = calls[0];
  assert.equal(request.sessionId, 'session-b1');
  assert.equal(request.query, '继续');
  assert.deepEqual(request.current, ['继续']);
  // 历史按角色加权：真实用户主题（最近 user 0.6）高于助手回复（最近 assistant 0.3）。
  assert.deepEqual(request.history, [
    { text: '帮我检查记忆插件的召回排序', weight: 0.6 },
    { text: '上一轮助手：召回应按 IDF 加权', weight: 0.3 },
  ]);
  const joined = [...request.current, ...request.history.map(item => item.text)].join('\n');
  for (const leak of [
    'SYSTEM_LEAK', 'DEVELOPER_LEAK', 'RUNTIME_LEAK', 'MEMORY_RECALL_LEAK', 'INSTR_LEAK',
    'SKILL_CATALOG_LEAK', 'TIME_LEAK', 'PTC_LEAK', 'COMPACT_LEAK', 'UNKNOWN_SOURCE_LEAK',
    'TOOL_LEAK', 'FOREIGN_ASSISTANT_LEAK', 'REASONING_SHOULD_NOT_LEAK', 'RUNTIME_SNAPSHOT',
  ]) {
    assert.ok(!joined.includes(leak), `查询不得包含污染内容：${leak}`);
  }
  assert.ok(request.signal instanceof AbortSignal, '应传入合并后的 AbortSignal');
});

test('B1：claimed 为空或只有注入快照（工具续步）时不召回、不重复注入', async () => {
  let recallCalls = 0;
  let injectedCalls = 0;
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 10 },
    recall: async () => { recallCalls += 1; return [match('m-rec00000001', 3)]; },
    onInjected: () => { injectedCalls += 1; },
  });
  const derive = () => [userMsg('之前的问题', 'h1'), assistantMsg('之前的回答', 'h2')];
  const snapshotDecision = { kind: 'enter', messages: [syntheticMsg('runtime-context', 'snap', 's1')] };
  const first = await runPreStep(handler, { messages: snapshotDecision.messages, decision: snapshotDecision, derive, sessionId: 's-tool' });
  assert.strictEqual(first.output, snapshotDecision, '无真实用户消息时原样返回 decision');
  const emptyDecision = { kind: 'enter', messages: [] };
  const second = await runPreStep(handler, { messages: [], decision: emptyDecision, derive, sessionId: 's-tool' });
  assert.strictEqual(second.output, emptyDecision);
  assert.equal(recallCalls, 0, '工具续步/空 claimed 不应触发召回');
  assert.equal(injectedCalls, 0, '也不应写命中');
});

test('B1：当前消息与历史按 id / 原文去重，不重复计权', async () => {
  const calls = [];
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async (request) => { calls.push(request); return []; },
  });
  await runPreStep(handler, {
    messages: [userMsg('召回排序有问题', 'c-1')],
    derive: () => [
      userMsg('召回排序有问题', 'c-1'),
      assistantMsg('我先看看召回排序实现', 'h-a1'),
      userMsg('召回排序有问题', 'old-different-id'),
      userMsg('继续', 'old-continue'),
      userMsg('继续', 'old-continue-2'),
      assistantMsg('好的', 'h-a2'),
    ],
    sessionId: 'session-dedupe',
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].current, ['召回排序有问题']);
  assert.deepEqual(calls[0].history, [
    { text: '我先看看召回排序实现', weight: 0.15 },
    { text: '继续', weight: 0.6 },
    { text: '好的', weight: 0.3 },
  ], '同 id / 同文当前消息应剔除，相邻重复历史只留一份；旧助手段按位置衰减到 0.15');
});

test('B1：多条 claimed 真实用户消息按原顺序进入 current，注入消息不占位', async () => {
  const calls = [];
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async (request) => { calls.push(request); return []; },
  });
  await runPreStep(handler, {
    messages: [
      userMsg('第一句', 'c-1'),
      syntheticMsg('runtime-context', 'SNAP', 'snap'),
      userMsg('第二句', 'c-2'),
    ],
    derive: () => [],
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].current, ['第一句', '第二句']);
  assert.equal(calls[0].query, '第一句\n第二句');
  assert.deepEqual(calls[0].history, []);
});

test('B1：历史有轮数界限：大量连续短消息只回看最近 3 个真实用户轮', async () => {
  const calls = [];
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async (request) => { calls.push(request); return []; },
  });
  // 情形 1：8 条连续短用户消息（无助手回复）→ 不能把 6 个更早话题全带进来，只取最近 3 条。
  const short = Array.from({ length: 8 }, (_, index) => userMsg(`短消息${index}`, `u-${index}`));
  await runPreStep(handler, { messages: [userMsg('当前问题', 'c-1')], derive: () => short, sessionId: 's-turns-1' });
  assert.deepEqual(calls[0].history.map(item => item.text), ['短消息5', '短消息6', '短消息7']);

  // 情形 2：4 个完整轮次（user/assistant 各 4 条）→ 只取最近 3 轮共 6 条，更早的 assistant 不残留。
  const turns = [];
  for (let index = 0; index < 4; index += 1) {
    turns.push(userMsg(`用户话题${index}`, `tu-${index}`));
    turns.push(assistantMsg(`助手回复${index}`, `ta-${index}`));
  }
  await runPreStep(handler, { messages: [userMsg('当前问题2', 'c-2')], derive: () => turns, sessionId: 's-turns-2' });
  assert.deepEqual(calls[1].history.map(item => item.text), [
    '用户话题1', '助手回复1', '用户话题2', '助手回复2', '用户话题3', '助手回复3',
  ]);
  assert.deepEqual(calls[1].history.map(item => item.weight), [0.3, 0.15, 0.45, 0.225, 0.6, 0.3]);
});

test('B1：deriveMessages 缺失/抛错/返回非数组时回退为仅本轮 claimed', async () => {
  const variants = [
    ['缺失', undefined],
    ['抛错', () => { throw new Error('derive failed'); }],
    ['返回 null', () => null],
    ['返回字符串', () => 'not-an-array'],
    ['返回非法条目', () => [null, 42, 'x', { role: 'user' }]],
  ];
  for (const [label, derive] of variants) {
    const calls = [];
    const handler = mountHarness({
      config: {},
      tokens: { count: () => 1 },
      recall: async (request) => { calls.push(request); return []; },
    });
    const options = { messages: [userMsg('回退问题', 'c-1')], sessionId: 'session-fallback' };
    if (derive !== undefined)
      options.derive = derive;
    await runPreStep(handler, options);
    assert.equal(calls.length, 1, `${label}：仍应召回当前消息`);
    assert.equal(calls[0].query, '回退问题', `${label}：当前文本不丢`);
    assert.deepEqual(calls[0].current, ['回退问题']);
    assert.deepEqual(calls[0].history, [], `${label}：历史回退为空`);
  }
});

test('B1：时间/预算配置为 0 或不含真实文本时直接跳过', async () => {
  let calls = 0;
  for (const config of [{ inject_max_rows: 0 }, { inject_max_tokens: 0 }]) {
    const handler = mountHarness({
      config,
      tokens: { count: () => 1 },
      recall: async () => { calls += 1; return []; },
    });
    await runPreStep(handler, { messages: [userMsg('记忆召回', 'c-1')], derive: () => [] });
  }
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async () => { calls += 1; return []; },
  });
  await runPreStep(handler, {
    messages: [{ id: 'empty', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '   ' }] }],
    derive: () => [],
  });
  assert.equal(calls, 0);
});

// ================================================================ B11：长文本

test('B11：超长当前消息保留首尾，尾部问题不再被 600 截掉', async () => {
  const calls = [];
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async (request) => { calls.push(request); return []; },
  });
  const head = '开头背景：这是一次很长的日志粘贴。';
  const tail = '请回答末尾的唯一问题：TAIL_QUESTION_召回排序怎么修？';
  const text = `${head}${'L'.repeat(5000)}${tail}`;
  await runPreStep(handler, { messages: [userMsg(text, 'c-long')], derive: () => [] });
  assert.equal(calls.length, 1);
  const query = calls[0].query;
  assert.ok(query.length <= 2000, `单条当前消息应受 2000 码元上限约束，实际 ${query.length}`);
  assert.ok(query.startsWith(head), '开头背景应保留');
  assert.ok(query.endsWith(tail), '末尾问题必须保留');
  assert.ok(query.includes('\n…\n'), '中间应有省略标记');
  assert.deepEqual(calls[0].current, [query]);
  assert.ok(!query.includes('L'.repeat(1500)), '被截掉的中段不应塞回查询');
});

test('B11：历史长消息首尾保留；总预算下当前优先、历史从新到旧且仍为旧→新顺序', async () => {
  const calls = [];
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async (request) => { calls.push(request); return []; },
  });
  const current = `当前问题${'C'.repeat(996)}`;
  const history = [];
  for (let index = 0; index < 6; index += 1) {
    history.push(userMsg(`H${index}-HEAD-${'h'.repeat(1990)}-H${index}-TAIL`, `h-${index}`));
  }
  await runPreStep(handler, { messages: [userMsg(current, 'c-1')], derive: () => history });
  assert.equal(calls.length, 1);
  const request = calls[0];
  assert.equal(request.current.length, 1);
  assert.ok(request.current[0].length <= 2000);
  const historyTexts = request.history.map(item => item.text);
  const totalChars = request.current.reduce((sum, text) => sum + text.length, 0)
    + historyTexts.reduce((sum, text) => sum + text.length, 0);
  assert.ok(totalChars <= 6000, `当前+历史总长应 ≤ 6000，实际 ${totalChars}`);
  assert.equal(request.current[0], current, '当前文本优先占预算且不截断');
  assert.equal(historyTexts.length, 3, '剩余 5000 字符只够从最新历史往前取 3 条：2000+2000+1000');
  assert.equal(historyTexts[0].startsWith('H3-HEAD-'), true);
  assert.ok(historyTexts[0].endsWith('-H3-TAIL'));
  assert.ok(historyTexts[0].length <= 1000, '最旧保留条只拿剩余预算，首尾保留');
  assert.ok(historyTexts[1].startsWith('H4-HEAD-') && historyTexts[1].endsWith('-H4-TAIL'));
  assert.ok(historyTexts[2].startsWith('H5-HEAD-') && historyTexts[2].endsWith('-H5-TAIL'));
  assert.ok(historyTexts[1].length <= 2000);
  // 三条都是真实 user 历史：最近 H5=0.6、H4=0.45、最旧 H3=0.3（同角色内越旧越低，下限为一半）。
  assert.deepEqual(request.history.map(item => item.weight), [0.3, 0.45, 0.6]);
});

test('B11：首尾截断不把代理对（emoji）从中间切开', async () => {
  const calls = [];
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async (request) => { calls.push(request); return []; },
  });
  // 6000 个 UTF-16 码元的 emoji；40% 头部与尾部边界都可能落在代理对中间。
  await runPreStep(handler, { messages: [userMsg('😀'.repeat(3000), 'c-emoji')], derive: () => [] });
  const query = calls[0].query;
  assert.ok(query.length <= 2000);
  assert.ok(query.includes('\n…\n'));
  const loneSurrogate = /([\uD800-\uDBFF](?![\uDC00-\uDFFF]))|((?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;
  assert.equal(loneSurrogate.test(query), false, '截断结果不得含孤立代理项');
  assert.equal(query.replace('\n…\n', '').replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''), '', '除省略标记外只应剩完整 emoji');
});

// ================================================================ B6 自动侧：信任共享入口

test('B6：harness 不做二次门槛/重排，只按共享入口返回顺序做行数预算并跳过重复 id', async () => {
  let injectedInfo = null;
  const matches = [match('m-low', 0.1), match('m-a', 10), match('m-a', 9), match('m-b', 5)];
  const handler = mountHarness({
    config: { inject_max_rows: 10, inject_max_tokens: 1_000_000 },
    tokens: { count: () => 1 },
    recall: async () => matches,
    onInjected: (info) => { injectedInfo = info; },
  });
  const { output } = await runPreStep(handler, { messages: [userMsg('任意查询', 'c-1')], derive: () => [] });
  assert.equal(output.messages.length, 2, '应追加一条召回消息');
  const injected = output.messages.at(-1);
  assert.equal(injected.source.kind, 'dsh-memory-recall');
  assert.deepEqual(injected.source.entries.map(entry => entry.id), ['m-low', 'm-a', 'm-b'], '低分项不得被二次砍掉，重复 id 只留首个，顺序不变');
  assert.deepEqual(injectedInfo.entries, injected.source.entries, 'onInjected 收到的选中条目一致');

  // 行数预算：前 2 行即停。
  const limited = mountHarness({
    config: { inject_max_rows: 2, inject_max_tokens: 1_000_000 },
    tokens: { count: () => 1 },
    recall: async () => matches,
  });
  const { output: limitedOut } = await runPreStep(limited, { messages: [userMsg('任意查询', 'c-2')], derive: () => [] });
  assert.deepEqual(limitedOut.messages.at(-1).source.entries.map(entry => entry.id), ['m-low', 'm-a']);
});

test('B6：选中结果为空时保持原 decision，不注入空消息', async () => {
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async () => [],
  });
  const decision = { kind: 'enter', messages: [userMsg('没有命中', 'c-1')] };
  const { output } = await runPreStep(handler, { messages: decision.messages, decision, derive: () => [] });
  assert.strictEqual(output, decision, '无候选不得注入空消息');
});

test('onInjected 写入失败/抛错只降级统计，不影响召回注入', async () => {
  const handler = mountHarness({
    config: {},
    tokens: { count: () => 1 },
    recall: async () => [match('m-x', 3)],
    onInjected: async () => { throw new Error('disk full'); },
  });
  const { output } = await runPreStep(handler, { messages: [userMsg('查询', 'c-1')], derive: () => [] });
  assert.equal(output.messages.length, 2, '采集失败不能让整轮对话失败');
  assert.deepEqual(output.messages.at(-1).source.entries.map(entry => entry.id), ['m-x']);
});

test('B6 自动侧端到端：时间窗外 ×0.85 跌破门槛的合格候选仍被 harness 注入（不做二次过滤）', async () => {
  const tenDaysAgo = new Date(NOW_MS - 10 * 86_400_000).toISOString();
  const entries = [
    indexEntry({
      id: 'm-time00000001', tags: ['发布方式', '灰度'], topic: '发布流程',
      summary: '灰度发布流程：先看监控再回滚', createdAt: tenDaysAgo, lastReinforcedAt: tenDaysAgo,
    }),
    ...Array.from({ length: 40 }, (_, index) => {
      const n = String(index + 1).padStart(2, '0');
      return indexEntry({
        id: `m-other00000${n}`, tags: [`杂项${n}`], topic: `其他主题${n}`,
        summary: `普通记录${n}：独立内容`, createdAt: NOW_ISO, lastReinforcedAt: NOW_ISO,
      });
    }),
  ];
  const query = '发布方式 今天';
  await withRoot(async (root) => {
    // 0 门槛探针：窗外条目的乘后分 = 基准分 × 0.85（“今天”窗内没有该条目）。
    const probeConfig = resolveConfig({ recall_threshold: 0 });
    const probe = await createFileRecall({ root, config: probeConfig })({ sessionId: 'session-probe', query, signal: SIGNAL });
    const probeHit = probe.find(item => item.id === 'm-time00000001');
    assert.ok(probeHit, '探针应召回 m-time00000001');
    assert.ok(probeHit.score > 0);
    const baseScore = probeHit.score / 0.85;
    // 门槛卡在 0.85×基准分 与 基准分 之间：时间系数前合格，乘完跌破门槛。
    const threshold = baseScore * 0.93;
    const config = resolveConfig({ recall_threshold: threshold });
    assert.ok(threshold > probeHit.score && threshold <= baseScore);

    // 共享入口保留它，且乘后分低于门槛。
    const direct = await createFileRecall({ root, config })({ sessionId: 'session-probe', query, signal: SIGNAL });
    const directHit = direct.find(item => item.id === 'm-time00000001');
    assert.ok(directHit, '共享入口必须保留基准分达线、时间降分后低于门槛的候选');
    assert.ok(directHit.score < config.recall_threshold);

    // 自动注入路径经 harness：只信任共享入口返回顺序，不得再按乘后 score 二次过滤。
    // 这里的 B6 契约是旧 harness「共享入口返回的合格候选不能再按乘后 score 二次过滤」；
    // 2.6 默认走 associative 高置信门控（medium 可不自动注入，留给第二段工具），
    // 因此用 associative:false 验证兼容旧通路，避免把新精度策略误判为时间二次过滤。
    const handler = mountPluginObject(createFileRecallPlugin(root, config, { associative: false }));
    const { output } = await runPreStep(handler, {
      messages: [userMsg(query, 'c-time')],
      derive: () => [],
      sessionId: 'session-b6-auto',
    });
    assert.equal(output.messages.length, 2, '合格但乘后低于门槛的条目应被注入');
    const injected = output.messages.at(-1);
    assert.equal(injected.source.kind, 'dsh-memory-recall');
    const hit = injected.source.entries.find(entry => entry.id === 'm-time00000001');
    assert.ok(hit, '自动注入应含时间窗外的合格条目');
    assert.ok(hit.score < config.recall_threshold, '乘后 score 低于门槛仍须保留（B6 自动侧）');
  }, entries);
});

// ================================================================ B4 / B12：admitted 事件桥

test('B4：真实两参 (session, event) 重放；首条事件只对账不双记，后续走 confirmed，重复事件不重计', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-admitted-1';
    const mounted = mountApply(root, { hit_mode: 'admitted' });
    assert.ok(mounted.listeners.has('session/event'), '应订阅 session/event');

    // 第一轮：契约尚未被证实，先由降级路径按 injected 记账。
    const first = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'c-1')],
      derive: () => [],
      sessionId,
    });
    assert.equal(first.output.messages.length, 2, '应注入一条召回消息');
    const injected1 = first.output.messages.at(-1);
    assert.equal(injected1.source.kind, 'dsh-memory-recall');
    assert.ok(injected1.source.entries.length > 0, '真实库应召回至少一条记忆');
    let hits = await allHits(root, sessionId);
    assert.equal(hits.length, injected1.source.entries.length, '契约证实前按 injected 记账');
    assert.ok(hits.every(hit => hit.stage === 'injected'));
    assert.equal(await readHitShard(root, safeSessionId(sessionId), hitHourKey(hits[0].injectedAt)).then(rows => rows.length), hits.length);

    const event1 = commitEventOf(injected1, 11);
    const admitted1 = readAdmittedRecall(sessionId, event1);
    assert.notEqual(admitted1, null, '注入消息应满足已提交事件校验（原文/来源/session 一致）');

    // 真实 DSH 签名：(session, event) 两参。
    mounted.emit('session/event', { id: sessionId }, event1);
    const receiptKey1 = `${safeSessionId(sessionId)}:11`;
    await waitFor(async () => Object.hasOwn(await readReceipts(root), receiptKey1), '首条回执占用');
    await sleep(80);
    hits = await allHits(root, sessionId);
    assert.equal(hits.length, injected1.source.entries.length, '首条事件不得再写 confirmed（不双记）');
    assert.ok(hits.every(hit => hit.stage === 'injected'));

    // 第二轮：契约已证实 → pre-step 不再预记，提交事件才写 confirmed（B12 精确口径）。
    const second = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'c-2')],
      derive: () => [],
      sessionId,
    });
    assert.equal(second.output.messages.length, 2, '第二轮仍应注入');
    const injected2 = second.output.messages.at(-1);
    await sleep(80);
    hits = await allHits(root, sessionId);
    assert.equal(hits.length, injected1.source.entries.length, '契约证实后 pre-step 不再写 injected');
    const beforeConfirm = hits.length;

    const event2 = commitEventOf(injected2, 12);
    mounted.emit('session/event', { id: sessionId }, event2);
    const expectedRows = beforeConfirm + injected2.source.entries.length;
    await waitFor(async () => (await allHits(root, sessionId)).length === expectedRows, '第二轮 confirmed 命中写入');
    hits = await allHits(root, sessionId);
    assert.deepEqual(
      hits.map(hit => hit.stage),
      [...Array(injected1.source.entries.length).fill('injected'), ...Array(injected2.source.entries.length).fill('confirmed')],
    );

    // 同一事件重放：receipt 去重，不再追加。
    mounted.emit('session/event', { id: sessionId }, event2);
    await sleep(150);
    const afterReplay = await allHits(root, sessionId);
    assert.equal(afterReplay.length, expectedRows, '重复提交事件不得重复计数');
    const receipts = await readReceipts(root);
    assert.ok(Object.hasOwn(receipts, `${safeSessionId(sessionId)}:12`));
  });
});

test('B4：admitted 宿主根本不发事件时持续降级 injected，不会零命中', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-admitted-noevent';
    const mounted = mountApply(root, { hit_mode: 'admitted' });
    for (const [index, text] of ['记忆召回', '记忆召回 怎么修'].entries()) {
      const { output } = await runPreStep(mounted.preStep, {
        messages: [userMsg(text, `c-${index}`)],
        derive: () => [],
        sessionId,
      });
      assert.equal(output.messages.length, 2);
    }
    const hits = await allHits(root, sessionId);
    assert.ok(hits.length >= 2, '无事件时每轮都应由降级路径写入命中');
    assert.ok(hits.every(hit => hit.stage === 'injected'));
    assert.deepEqual(await readReceipts(root), {}, '无事件时不应占用回执');
  });
});

test('B4：任意事件 / 非召回消息 / 畸形载荷都不算契约成立，之后仍降级 injected', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-admitted-noise';
    const mounted = mountApply(root, { hit_mode: 'admitted' });
    const first = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'c-1')],
      derive: () => [],
      sessionId,
    });
    assert.equal(first.output.messages.length, 2);

    // 1) 合法两参但不是召回消息：turn/start、真实用户消息、tool 结果。
    mounted.emit('session/event', { id: sessionId }, { type: 'turn/start', seq: 1, time: NOW_MS, data: { turn: 1 } });
    mounted.emit('session/event', { id: sessionId }, {
      type: 'user/message', surfaceOp: 'append', seq: 2, time: NOW_MS,
      data: userMsg('记忆召回', 'real-user'),
    });
    mounted.emit('session/event', { id: sessionId }, {
      type: 'tool/result', seq: 3, time: NOW_MS,
      data: { turn: 1, step: 1, message: { id: 't', role: 'tool', source: { kind: 'tool', callId: 'c' }, content: [] } },
    });
    // 2) 畸形/半截载荷。
    mounted.emit('session/event', null, null);
    mounted.emit('session/event', { sessionId }, { event: { type: 'user/message' } });
    mounted.emit('session/event', { id: sessionId }, { type: 'user/message' });
    // 3) 冒充本插件来源但原文对不上（readAdmittedRecall 必须拒绝）。
    mounted.emit('session/event', { id: sessionId }, {
      type: 'user/message', surfaceOp: 'append', seq: 4, time: NOW_MS,
      data: {
        id: 'fake-recall', role: 'user',
        source: { kind: 'dsh-memory-recall', form: 'recall', version: 1, sessionId, injectedAt: NOW_ISO, entries: [] },
        content: [{ type: 'text', text: 'not-rendered-recall' }],
      },
    });

    await sleep(40);
    for (const text of ['记忆召回 再来', '记忆召回 第三次']) {
      const { output } = await runPreStep(mounted.preStep, {
        messages: [userMsg(text, `c-${text}`)],
        derive: () => [],
        sessionId,
      });
      assert.equal(output.messages.length, 2, '仍应正常召回注入');
    }
    const hits = await allHits(root, sessionId);
    assert.equal(hits.length, 3 * first.output.messages.at(-1).source.entries.length, '三轮都走降级 injected 记账');
    assert.ok(hits.every(hit => hit.stage === 'injected'));
    assert.deepEqual(await readReceipts(root), {}, '未确认任何事件回执');
  });
});

test('B4：宿主拒绝事件订阅（ctx.on 抛错）时回退纯 injected 记账', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-admitted-reject';
    const mounted = mountApply(root, { hit_mode: 'admitted' }, { rejectEvents: true });
    for (const [index, text] of ['记忆召回', '记忆召回 回退'].entries()) {
      const { output } = await runPreStep(mounted.preStep, {
        messages: [userMsg(text, `c-${index}`)],
        derive: () => [],
        sessionId,
      });
      assert.equal(output.messages.length, 2);
    }
    const hits = await allHits(root, sessionId);
    assert.ok(hits.length >= 2);
    assert.ok(hits.every(hit => hit.stage === 'injected'));
    assert.deepEqual(await readReceipts(root), {});
  });
});

test('B4：旧式单对象 {sessionId, event} 载荷仍能对账并切换，首条不双记', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-admitted-legacy';
    const mounted = mountApply(root, { hit_mode: 'admitted' });
    const first = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'c-1')],
      derive: () => [],
      sessionId,
    });
    const injected1 = first.output.messages.at(-1);
    const count1 = injected1.source.entries.length;
    mounted.emit('session/event', { sessionId, event: commitEventOf(injected1, 21) });
    await waitFor(async () => Object.hasOwn(await readReceipts(root), `${safeSessionId(sessionId)}:21`), '旧载荷回执占用');
    await sleep(80);
    let hits = await allHits(root, sessionId);
    assert.equal(hits.length, count1);
    assert.ok(hits.every(hit => hit.stage === 'injected'));

    const second = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'c-2')],
      derive: () => [],
      sessionId,
    });
    const injected2 = second.output.messages.at(-1);
    mounted.emit('session/event', { sessionId, event: commitEventOf(injected2, 22) });
    await waitFor(async () => (await allHits(root, sessionId)).length === count1 + injected2.source.entries.length, '旧载荷 confirmed 写入');
    hits = await allHits(root, sessionId);
    assert.ok(hits.slice(count1).every(hit => hit.stage === 'confirmed'));
  });
});

test('B4：acknowledgeAdmittedRecallEvent 只占回执不写分片，后续 confirmed 重放被挡住', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-ack';
    const handler = mountHarness({
      config: {},
      tokens: { count: () => 1 },
      recall: async () => [match('m-rec00000001', 3.3)],
    });
    const { output } = await runPreStep(handler, {
      messages: [userMsg('记忆召回', 'c-1')],
      derive: () => [],
      sessionId,
    });
    const injected = output.messages.at(-1);
    const event = commitEventOf(injected, 31);
    assert.equal(await acknowledgeAdmittedRecallEvent(root, sessionId, event), true, '首次对账占用回执');
    assert.equal(await acknowledgeAdmittedRecallEvent(root, sessionId, event), false, '重复对账被回执挡住');
    assert.equal(await recordAdmittedRecallEvent(root, sessionId, event), 0, '已对账的注入不再写 confirmed');
    assert.deepEqual(await allHits(root, sessionId), [], '对账只占回执、不写分片');
    assert.ok(Object.hasOwn(await readReceipts(root), `${safeSessionId(sessionId)}:31`));
    // 非召回事件不被对账。
    assert.equal(await acknowledgeAdmittedRecallEvent(root, sessionId, { type: 'turn/start', seq: 32, time: NOW_MS, data: { turn: 1 } }), false);
  });
});

test('B4：provisional 对账表有界、按 (sessionId, injectedAt) 隔离并会过期清理', () => {
  const table = createProvisionalInjections(2, 1000);
  rememberProvisional(table, 's-a', 't1', 100);
  rememberProvisional(table, 's-b', 't1', 100); // 相同 injectedAt 不同会话不串
  assert.equal(table.entries.size, 2);
  assert.equal(takeProvisional(table, 's-a', 't1', 200), true);
  assert.equal(takeProvisional(table, 's-a', 't1', 200), false, '同一条只能消费一次');
  assert.equal(takeProvisional(table, 's-c', 't1', 200), false, '未知会话不误伤');
  assert.equal(takeProvisional(table, 's-b', 't1', 200), true);

  // 上限淘汰最旧：max=2，写入第 3 条时淘汰最早的 t1。
  rememberProvisional(table, 's-a', 't1', 100);
  rememberProvisional(table, 's-a', 't2', 110);
  rememberProvisional(table, 's-a', 't3', 120);
  assert.equal(table.entries.size, 2);
  assert.equal(takeProvisional(table, 's-a', 't1', 130), false, '超上限时最旧的记录被淘汰');
  assert.equal(takeProvisional(table, 's-a', 't2', 130), true);
  assert.equal(table.entries.size, 1, '剩 t3');

  // 过期清理：t3@120、t4@200，TTL=1000；now=1150 时 t3 过期被清、t4 仍未过期。
  rememberProvisional(table, 's-a', 't4', 200);
  assert.equal(takeProvisional(table, 's-a', 't3', 1150), false, '过期项不可再对账');
  assert.equal(table.entries.size, 1, '过期清理只删 t3，保留未过期的 t4');
  assert.equal(takeProvisional(table, 's-a', 't4', 1150), true);
  assert.equal(table.entries.size, 0);
  assert.equal(takeProvisional(table, 's-a', 't4', 5000), false);
});

test('B4：并发会话互不串账；先确认的会话不误伤另一会话的 provisional，重放不重计', async () => {
  await withRoot(async (root) => {
    const sessionA = 'session-race-a';
    const sessionB = 'session-race-b';
    const mounted = mountApply(root, { hit_mode: 'admitted' });
    const a1 = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'a-1')], derive: () => [], sessionId: sessionA,
    });
    const b1 = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'b-1')], derive: () => [], sessionId: sessionB,
    });
    const a1Msg = a1.output.messages.at(-1);
    const b1Msg = b1.output.messages.at(-1);
    const countA = a1Msg.source.entries.length;
    const countB = b1Msg.source.entries.length;
    const eA1 = commitEventOf(a1Msg, 51);
    const eB1 = commitEventOf(b1Msg, 61);
    assert.notEqual(readAdmittedRecall(sessionA, eA1), null);
    assert.notEqual(readAdmittedRecall(sessionB, eB1), null);
    assert.equal(readAdmittedRecall(sessionA, eB1), null, 'B 的事件不得按 A 的会话记账');
    assert.equal(readAdmittedRecall(sessionB, eA1), null, 'A 的事件不得按 B 的会话记账');
    let hitsA = await allHits(root, sessionA);
    let hitsB = await allHits(root, sessionB);
    assert.equal(hitsA.length, countA);
    assert.equal(hitsB.length, countB);
    assert.ok(hitsA.every(hit => hit.stage === 'injected') && hitsB.every(hit => hit.stage === 'injected'));

    // A 的首条提交事件到达：确认契约、只对账 A1。
    mounted.emit('session/event', { id: sessionA }, eA1);
    await waitFor(async () => Object.hasOwn(await readReceipts(root), `${safeSessionId(sessionA)}:51`), 'A1 回执');
    await sleep(80);
    hitsA = await allHits(root, sessionA);
    hitsB = await allHits(root, sessionB);
    assert.equal(hitsA.length, countA);
    assert.ok(hitsA.every(hit => hit.stage === 'injected'));
    assert.equal(hitsB.length, countB);
    assert.ok(hitsB.every(hit => hit.stage === 'injected'), 'B 的命中不因 A 确认而改变');
    assert.equal(Object.hasOwn(await readReceipts(root), `${safeSessionId(sessionB)}:61`), false, '未消费 B 的回执');

    // 契约已确认：B 第二轮不再预记；但 B 第一轮仍在 provisional 中 → 其事件只对账不写 confirmed。
    const b2 = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'b-2')], derive: () => [], sessionId: sessionB,
    });
    const b2Msg = b2.output.messages.at(-1);
    assert.equal(b2Msg.source.kind, 'dsh-memory-recall');
    const eB2 = commitEventOf(b2Msg, 62);
    mounted.emit('session/event', { id: sessionB }, eB1);
    await waitFor(async () => Object.hasOwn(await readReceipts(root), `${safeSessionId(sessionB)}:61`), 'B1 回执');
    await sleep(80);
    hitsB = await allHits(root, sessionB);
    assert.equal(hitsB.length, countB, 'B1 已按 injected 记过，不再写 confirmed');
    assert.ok(hitsB.every(hit => hit.stage === 'injected'));

    mounted.emit('session/event', { id: sessionB }, eB2);
    await waitFor(async () => (await allHits(root, sessionB)).length === countB + b2Msg.source.entries.length, 'B2 confirmed');
    hitsB = await allHits(root, sessionB);
    assert.ok(hitsB.slice(countB).every(hit => hit.stage === 'confirmed'));
    // A 的命中始终只有 A1 的 injected，未被 B 的事件污染。
    hitsA = await allHits(root, sessionA);
    assert.equal(hitsA.length, countA);

    // 重放 B2 与 A1：都不重计。
    mounted.emit('session/event', { id: sessionB }, eB2);
    mounted.emit('session/event', { id: sessionA }, eA1);
    await sleep(150);
    assert.equal((await allHits(root, sessionB)).length, countB + b2Msg.source.entries.length);
    assert.equal((await allHits(root, sessionA)).length, countA);
  });
});

// ================================================================ 真实接线：apply → 插件 → 注入 + 命中

test('接线：apply(injected) 端到端走共享排序入口，注入消息含真实历史并写 injected 命中', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-wiring-injected';
    const mounted = mountApply(root, { hit_mode: 'injected' });
    assert.equal(mounted.listeners.has('session/event'), false, '默认 injected 不应订阅事件或关闭注入即记');
    // 当前只有“继续”，主题在前一轮真实用户消息里（B1 端到端）。
    const { output } = await runPreStep(mounted.preStep, {
      messages: [userMsg('继续', 'c-1'), syntheticMsg('runtime-context', 'snap', 's-1')],
      derive: () => [userMsg('帮我检查记忆插件的召回排序', 'h-1')],
      sessionId,
    });
    assert.equal(output.messages.length, 3, 'decision 原有两条 + 召回一条');
    const injected = output.messages.at(-1);
    assert.equal(injected.source.kind, 'dsh-memory-recall');
    assert.ok(injected.source.entries.some(entry => entry.id === 'm-rec00000001'), '历史主题应带出记忆召回记忆');
    assert.ok(injected.source.entries.every(entry => entry.clue === 'normal'));
    for (const entry of injected.source.entries) {
      assert.deepEqual(Object.keys(entry).sort(), ['clue', 'id', 'match', 'score', 'strength', 'summary', 'tags', 'topic'], '注入条目只含 RecallMatch 字段，无调试字段泄漏');
    }
    const hits = await allHits(root, sessionId);
    assert.equal(hits.length, injected.source.entries.length);
    assert.ok(hits.every(hit => hit.stage === 'injected' && hit.clue === 'normal'));
    assert.equal(hits[0].injectedAt, injected.source.injectedAt);
    // 没有真实用户消息的续步：不再重复注入、不重复记账。
    await runPreStep(mounted.preStep, {
      messages: [syntheticMsg('runtime-context', 'snap2', 's-2')],
      derive: () => [userMsg('帮我检查记忆插件的召回排序', 'h-1'), injected],
      sessionId,
    });
    assert.equal((await allHits(root, sessionId)).length, injected.source.entries.length, '工具续步不得重复写命中');
  });
});

test('接线：createFileRecall 直接调用时 query=当前、history 为历史段，返回字段为 RecallMatch', async () => {
  await withRoot(async (root) => {
    const recall = createFileRecall({ root, now: () => NOW_ISO });
    const controller = new AbortController();
    const result = await recall({
      sessionId: 'session-direct',
      query: '记忆召回',
      current: ['记忆召回'],
      history: [],
      signal: controller.signal,
    });
    assert.ok(result.length >= 1);
    assert.equal(result[0].clue, 'normal');
    assert.deepEqual(Object.keys(result[0]).sort(), ['clue', 'id', 'match', 'score', 'strength', 'summary', 'tags', 'topic']);
    assert.ok(result.some(entry => entry.id === 'm-rec00000001'));
    // 中止信号在召回时被尊重。
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(() => recall({ sessionId: 'session-direct', query: '记忆召回', signal: aborted.signal }));
  });
});

test('接线：admitted 真实索引库注入的 source.entries 与 readAdmittedRecall 校验一致（不依赖测试手写 renderRecall）', async () => {
  await withRoot(async (root) => {
    const sessionId = 'session-wiring-admitted';
    const mounted = mountApply(root, { hit_mode: 'admitted' });
    const { output } = await runPreStep(mounted.preStep, {
      messages: [userMsg('记忆召回', 'c-1')],
      derive: () => [],
      sessionId,
    });
    const injected = output.messages.at(-1);
    assert.equal(injected.source.kind, 'dsh-memory-recall');
    assert.notEqual(readAdmittedRecall(sessionId, commitEventOf(injected, 41)), null);
    // sessionId 不一致的已提交事件不得被接受。
    assert.equal(readAdmittedRecall('another-session', commitEventOf(injected, 41)), null);
    // surfaceOp 不是 append 的替换事件不得被接受。
    assert.equal(readAdmittedRecall(sessionId, commitEventOf(injected, 41, 'user/message', { op: 'replace', startSeq: 1, endSeq: 2 })), null);
  });
});
