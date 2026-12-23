/**
 * 2.6.0 可观测性后端回归：遥测采集/聚合/HTTP、结构化运行日志、渐进预算工具、
 * 记忆使用回执与 memory_logs。
 *
 * 导入路径与既有测试一致使用 ../dist/*.js（由 `npm run build:ts` 生成）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TELEMETRY_PATH, apply } from '../dist/plugin/host.js';
import { createMemoryTools } from '../dist/plugin/tools.js';
import { resolveConfig } from '../dist/config.js';
import { serializeIndexTable, serializeBodyLine } from '../dist/storage/format.js';
import { countTokens } from '../dist/storage/tokens.js';
import {
  appendRuntimeRecord,
  readRuntimeRecords,
  pruneRuntimeFiles,
  RUNTIME_LOG_POLICY,
} from '../dist/storage/runtime-store.js';
import { hashSessionId, sanitizePreview } from '../dist/core/privacy.js';
import {
  TELEMETRY_THRESHOLDS,
  classifyAlert,
  estimateToolCallOverhead,
  finishTurn,
  getTelemetry,
  recordMemoryToolCall,
  recordRecallInjection,
  updateRecallDecision,
} from '../dist/core/telemetry.js';
import {
  bridgePluginLogger,
  logRuntimeEvent,
  readRuntimeLogs,
} from '../dist/core/runtime-log.js';
import { readUsageReceipts } from '../dist/core/memory-use.js';

let validateJsonSchemaValue = null;
try {
  ({ validateJsonSchemaValue } = await import('@deepseek-ai/dsh-tools'));
}
catch {
  validateJsonSchemaValue = null;
}

const DAY_MS = 86_400_000;

async function withRoot(prefix, run) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await run(root);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
}

function makeEntry(id, topic, summary, overrides = {}) {
  const fresh = new Date().toISOString();
  return {
    id, file: 'facts.md', zone: 'hot', tags: ['发布', '灰度', '流程'],
    lastReinforcedAt: fresh, rep: 0, confidence: '高', pin: false,
    fadeCandidateAt: null, fadedAt: null, createdAt: fresh, topic, summary,
    ...overrides,
  };
}

function bodyOf(entry, value, reason = '') {
  return {
    id: entry.id, key: entry.topic, value, reason, tags: [...entry.tags],
    eventAt: null, observedAt: entry.createdAt, updatedAt: entry.createdAt,
  };
}

async function seedLibrary(root, { entries, bodies = [] }) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
  if (bodies.length > 0) {
    const lines = bodies.map(body => serializeBodyLine(body)).join('\n');
    await writeFile(join(root, 'facts.md'), `${lines}\n`, 'utf8');
  }
}

function publishCorpus(count = 25) {
  const entries = [];
  for (let index = 1; index <= count; index += 1) {
    const n = String(index).padStart(2, '0');
    entries.push(makeEntry(
      `m-pub${n}`,
      `发布流程${n}`,
      `灰度发布流程${n}：${'先看监控再回滚，这一段摘要故意写得很长用来验证紧凑摘要截断与预算控制。发布前核对监控面板、灰度比例、回滚开关与值班人；发布后观察错误率、延迟与日志。'.repeat(4)}`,
    ));
  }
  for (let index = 1; index <= 10; index += 1) {
    const n = String(index).padStart(2, '0');
    entries.push(makeEntry(`m-oth${n}`, `其他主题${n}`, `普通记录${n}：独立内容`, { tags: [`杂项${n}`, `类${n}`, `别${n}`] }));
  }
  return entries;
}

function fakeSession(sessionId, turnId) {
  return {
    id: sessionId,
    deriveMessages: () => [{ id: turnId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问题原文不应进入遥测' }] }],
  };
}

function fakeExec(sessionId, turnId, callId) {
  return { callId, agent: { session: fakeSession(sessionId, turnId) } };
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function makeContext() {
  const routes = new Map();
  const disposers = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    on() { return () => {}; },
    get() { return undefined; },
    fiber: { entry: { config: {} } },
    webServer: {
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
    },
  };
  return { ctx, routes, disposers };
}

function makeResponse() {
  return {
    statusCode: 0, body: '',
    writeHead(code) { this.statusCode = code; },
    end(body) { this.body = body ?? ''; },
    get json() { return JSON.parse(this.body); },
  };
}

function getRequest(url, headers = {}) {
  return { method: 'GET', url, headers: { host: '127.0.0.1:62918', ...headers } };
}

// ---------------------------------------------------------------- 隐私与阈值

test('2.6·阈值分档：恰好3000/6000为黄，3001/6001越界升级', () => {
  assert.deepEqual(TELEMETRY_THRESHOLDS, { warn: 3000, danger: 6000 });
  assert.equal(classifyAlert(0), 'none');
  assert.equal(classifyAlert(3000), 'none');
  assert.equal(classifyAlert(3001), 'warn');
  assert.equal(classifyAlert(6000), 'warn');
  assert.equal(classifyAlert(6001), 'danger');
  assert.equal(classifyAlert(Number.NaN), 'none');
});

test('2.6·查询预览脱敏截断≤60字符且敏感不留原文；参数开销估算稳定', () => {
  const long = '请继续排查发布流程的问题'.repeat(20);
  const preview = sanitizePreview(long);
  assert.ok(Array.from(preview).length <= 60);
  assert.ok(preview.endsWith('…'));
  for (const secret of [
    'password=hunter2',
    '我的密码是 secret123',
    'api_key: sk-123...',
    'Bearer eyJhbGciOiJIUzI1NiJ9',
    '身份证 138001380001234567',
  ]) {
    const out = sanitizePreview(secret);
    assert.equal(out, '[已脱敏]', `敏感预览必须整体脱敏: ${secret}`);
    assert.ok(!out.includes('hunter2'));
  }
  assert.equal(sanitizePreview('继续排查发布问题'), '继续排查发布问题');
  assert.equal(sanitizePreview(42), '');
  const small = estimateToolCallOverhead('memory_recall', { query: '发布流程' });
  const bigger = estimateToolCallOverhead('memory_recall', { query: '发布流程', limit: 8 });
  assert.ok(small > 0);
  assert.ok(bigger > small);
  assert.equal(
    estimateToolCallOverhead('memory_logs', {}),
    estimateToolCallOverhead('memory_logs', {}),
  );
});

// ---------------------------------------------------------------- 遥测

test('2.6·遥测按会话/轮次聚合、同callId幂等、阈值与分页', async () => {
  await withRoot('dsh-obs-telemetry-', async (root) => {
    const nowMs = Date.now();
    const at = offset => new Date(nowMs + offset).toISOString();
    const sessionA = 'session-A';
    const sessionB = 'session-B';
    const autoText = '自动注入块内容'.repeat(20);
    assert.equal(await recordRecallInjection({
      root, sessionId: sessionA, turnId: 'turn-a1', callId: 'auto-a1',
      at: at(-600_000), query: '发布流程 怎么灰度', renderedText: autoText,
      entries: [{ id: 'm-1' }, { id: 'm-2' }, { id: 'm-3' }], durationMs: 12,
    }), true);
    // 同 callId 重复写：幂等不双计。
    assert.equal(await recordRecallInjection({
      root, sessionId: sessionA, turnId: 'turn-a1', callId: 'auto-a1',
      at: at(-600_000), query: '发布流程 怎么灰度', renderedText: autoText,
      entries: [{ id: 'm-1' }, { id: 'm-2' }, { id: 'm-3' }], durationMs: 12,
    }), true);
    const resultText = JSON.stringify({ items: [{ id: 'm-1' }] }, null, 2);
    const argsA = { query: '发布流程' };
    await recordMemoryToolCall({
      root, sessionId: sessionA, turnId: 'turn-a1', callId: 'call-r1', kind: 'tool_recall',
      toolName: 'memory_recall', args: argsA, resultText, returnedCount: 1, ids: ['m-1'],
      hasMore: false, truncated: false, durationMs: 5, at: at(-590_000),
    });
    await recordMemoryToolCall({
      root, sessionId: sessionA, turnId: 'turn-a1', callId: 'call-r1', kind: 'tool_recall',
      toolName: 'memory_recall', args: argsA, resultText, returnedCount: 1, ids: ['m-1'],
      hasMore: false, truncated: false, durationMs: 5, at: at(-590_000),
    });
    await recordMemoryToolCall({
      root, sessionId: sessionA, turnId: 'turn-a1', callId: 'call-read1', kind: 'tool_read',
      toolName: 'memory_read_entry', args: { id: 'm-1' }, resultText: '{"found":true}',
      returnedCount: 1, ids: ['m-1'], hasMore: true, truncated: true, durationMs: 3, at: at(-580_000),
    });
    await Promise.all([
      recordMemoryToolCall({
        root, sessionId: sessionB, turnId: 'turn-b1', callId: 'call-b1', kind: 'tool_recall',
        toolName: 'memory_recall', args: { query: '另一个话题' }, resultText: 'B结果'.repeat(50),
        returnedCount: 2, ids: ['m-9', 'm-10'], hasMore: false, truncated: false,
        durationMs: 7, at: at(-570_000), query: '另一个话题',
      }),
      recordMemoryToolCall({
        root, sessionId: sessionA, turnId: 'turn-a1', callId: 'call-ack1', kind: 'tool_ack',
        toolName: 'memory_use', args: { ids: ['m-1'] }, resultText: '{"ok":true}',
        returnedCount: 1, ids: ['m-1'], at: at(-560_000),
      }),
    ]);
    await updateRecallDecision({
      root, sessionId: 'session-C', turnId: 'turn-c1', decision: 'skipped', trigger: 'none',
      at: at(-550_000), query: '继续', reason: '纯承接且无新主题，无需回忆',
    });
    await recordRecallInjection({
      root, sessionId: 'session-old', turnId: 'turn-old', callId: 'auto-old',
      at: new Date(nowMs - 3 * DAY_MS).toISOString(), query: '旧话题', renderedText: '旧注入',
      entries: [{ id: 'm-old' }],
    });
    for (const [turnId, tokens, offset] of [
      ['t-3000', 3000, -540_000], ['t-3001', 3001, -530_000],
      ['t-6000', 6000, -520_000], ['t-6001', 6001, -510_000],
    ]) {
      await recordRecallInjection({
        root, sessionId: 'session-T', turnId, callId: `c-${turnId}`,
        at: at(offset), query: `阈值${tokens}`, renderedText: '', memoryTokens: tokens,
        returnedCount: 1, ids: ['m-t'],
      });
    }
    await finishTurn({
      root, sessionId: 'session-T', turnId: 't-3000', status: 'aborted',
      at: at(-500_000), endedAt: at(-500_000),
    });

    const all = await getTelemetry({ root, days: 30, limit: 100 });
    assert.equal(all.ok, true);
    assert.equal(all.retentionDays, 30);
    assert.deepEqual(all.thresholds, { warn: 3000, danger: 6000 });
    assert.equal(all.summary.estimated, true);
    assert.equal(all.summary.turns, all.turns.length);
    assert.equal(all.summary.calls, all.turns.reduce((sum, turn) => sum + turn.totals.calls, 0));
    assert.equal(all.summary.memoryTokens, all.turns.reduce((sum, turn) => sum + turn.totals.memoryTokens, 0));
    assert.equal(all.summary.over3000, all.turns.filter(turn => turn.totals.memoryTokens > 3000).length);
    assert.equal(all.summary.over6000, all.turns.filter(turn => turn.totals.memoryTokens > 6000).length);
    assert.ok(all.summary.over3000 >= 3);
    assert.equal(all.summary.over6000, 1);
    assert.equal(all.hasMore, false);
    assert.equal(all.nextCursor, null);
    assert.ok(all.turns.every((turn, index) => index === 0 || all.turns[index - 1].startedAt >= turn.startedAt));

    const hashA = hashSessionId(sessionA);
    const hashB = hashSessionId(sessionB);
    assert.notEqual(hashA, hashA.toUpperCase());
    const turnA = all.turns.find(turn => turn.sessionId === hashA && turn.turnId === 'turn-a1');
    assert.ok(turnA);
    assert.equal(turnA.calls.length, 4);
    assert.deepEqual(turnA.calls.map(call => call.kind), ['auto_recall', 'tool_recall', 'tool_read', 'tool_ack']);
    assert.ok(turnA.calls.every((call, index) => index === 0 || turnA.calls[index - 1].at <= call.at));
    assert.equal(turnA.decision, 'injected');
    assert.equal(turnA.trigger, 'mixed');
    assert.equal(turnA.queryPreview, '发布流程 怎么灰度');
    assert.equal(turnA.status, 'completed');
    assert.ok(turnA.endedAt);
    const autoCall = turnA.calls[0];
    assert.equal(autoCall.callId, 'auto-a1');
    assert.equal(autoCall.memoryTokens, countTokens(autoText));
    assert.deepEqual(autoCall.ids, ['m-1', 'm-2', 'm-3']);
    assert.equal(autoCall.alert, 'none');
    const toolRecallCall = turnA.calls[1];
    assert.equal(
      toolRecallCall.memoryTokens,
      countTokens(resultText) + estimateToolCallOverhead('memory_recall', argsA),
    );
    assert.equal(toolRecallCall.hasMore, false);
    assert.equal(toolRecallCall.truncated, false);
    assert.equal(turnA.totals.memoryTokens, turnA.calls.reduce((sum, call) => sum + call.memoryTokens, 0));
    assert.equal(turnA.totals.calls, 4);
    assert.equal(turnA.totals.returnedCount, 6);

    const turnB = all.turns.find(turn => turn.sessionId === hashB && turn.turnId === 'turn-b1');
    assert.ok(turnB);
    assert.equal(turnB.calls.length, 1);
    assert.equal(turnB.decision, 'tool_only');
    assert.equal(turnB.trigger, 'tool');
    assert.deepEqual(turnB.calls[0].ids, ['m-9', 'm-10']);
    assert.notEqual(turnA.sessionId, turnB.sessionId);

    const turnC = all.turns.find(turn => turn.turnId === 'turn-c1');
    assert.ok(turnC);
    assert.equal(turnC.decision, 'skipped');
    assert.equal(turnC.trigger, 'none');
    assert.equal(turnC.totals.calls, 0);
    assert.equal(turnC.totals.memoryTokens, 0);
    assert.equal(turnC.queryPreview, '继续');

    const byId = id => all.turns.find(turn => turn.turnId === id);
    assert.equal(byId('t-3000').alert, 'none');
    assert.equal(byId('t-3001').alert, 'warn');
    assert.equal(byId('t-6000').alert, 'warn');
    assert.equal(byId('t-6001').alert, 'danger');
    assert.equal(byId('t-3000').status, 'aborted');
    assert.equal(byId('t-3000').endedAt, at(-500_000));

    // 原始 sessionId、注入正文与真实问题都不落遥测文件。
    const runtimeDir = join(root, '.runtime');
    const telemetryFile = (await readdir(runtimeDir)).find(name => name.startsWith('telemetry-'));
    assert.ok(telemetryFile);
    const persisted = await readFile(join(runtimeDir, telemetryFile), 'utf8');
    assert.ok(!persisted.includes(sessionA));
    assert.ok(!persisted.includes(autoText));
    assert.ok(!persisted.includes('问题原文'));

    // days 窗口过滤（3 天前的轮次不进入 1 天窗口，summary 同步收窄）。
    const day = await getTelemetry({ root, days: 1, limit: 100, now: new Date(nowMs) });
    assert.equal(day.ok, true);
    assert.equal(day.turns.some(turn => turn.turnId === 'turn-old'), false);
    assert.equal(day.summary.turns, day.turns.length);
    assert.equal(day.summary.calls, day.turns.reduce((sum, turn) => sum + turn.totals.calls, 0));

    // 游标分页：不重不漏，summary 基于 days 筛选范围不随分页变化。
    const page1 = await getTelemetry({ root, limit: 2, now: new Date(nowMs) });
    assert.equal(page1.turns.length, 2);
    assert.equal(page1.hasMore, true);
    assert.ok(page1.nextCursor);
    assert.equal(page1.summary.turns, all.turns.length);
    const collected = [...page1.turns.map(turn => turn.turnId)];
    let cursor = page1.nextCursor;
    let guard = 0;
    while (cursor !== null && guard < 30) {
      const page = await getTelemetry({ root, limit: 2, before: cursor, now: new Date(nowMs) });
      assert.equal(page.summary.turns, all.turns.length);
      collected.push(...page.turns.map(turn => turn.turnId));
      cursor = page.nextCursor;
      guard += 1;
      if (!page.hasMore)
        break;
    }
    assert.equal(collected.length, all.turns.length);
    assert.equal(new Set(collected).size, all.turns.length);

    await assert.rejects(() => getTelemetry({ root, days: 0 }), RangeError);
    await assert.rejects(() => getTelemetry({ root, days: 31 }), RangeError);
    await assert.rejects(() => getTelemetry({ root, days: 1.5 }), RangeError);
    await assert.rejects(() => getTelemetry({ root, limit: 0 }), RangeError);
    await assert.rejects(() => getTelemetry({ root, limit: 101 }), RangeError);
    await assert.rejects(() => getTelemetry({ root, before: 'not!valid!' }), RangeError);
    await assert.rejects(() => getTelemetry({ root, before: Buffer.from('{}').toString('base64url') }), RangeError);

    // 真实 / 坏行 / 符号链接
    await appendFile(join(runtimeDir, telemetryFile), 'not-json\n{"v":1,"t":"call"}\n[]\n', 'utf8');
    const afterBad = await getTelemetry({ root, limit: 100, now: new Date(nowMs) });
    assert.equal(afterBad.ok, true);
    assert.equal(afterBad.turns.length, all.turns.length);
    assert.equal(afterBad.summary.calls, all.summary.calls);
  });
});

test('2.6·遥测持久化：轮转顺序、保留期清理、符号链接拒绝与写入失败隔离', async () => {
  await withRoot('dsh-obs-store-', async (root) => {
    const policy = { prefix: 'probe', retentionDays: 2, maxFileBytes: 260, maxTotalBytes: 4096 };
    const now = new Date('2026-12-22T10:00:00.000Z');
    const old = new Date('2026-12-10T10:00:00.000Z');
    await appendRuntimeRecord(root, policy, { v: 1, seq: 0, at: old.toISOString() }, { now: old });
    const oldName = 'probe-2026-12-10.jsonl';
    assert.ok(existsSync(join(root, '.runtime', oldName)));
    for (let seq = 1; seq <= 4; seq += 1) {
      await appendRuntimeRecord(root, policy, { v: 1, seq, at: now.toISOString(), pad: 'x'.repeat(80) }, { now });
    }
    const names = await readdir(join(root, '.runtime'));
    assert.equal(names.includes(oldName), false, '超过保留期的文件应被清理');
    assert.ok(names.some(name => /^probe-2026-12-22\.\d+\.jsonl$/.test(name)), '超限应先轮转再写');
    const loaded = await readRuntimeRecords(root, policy);
    assert.deepEqual(loaded.records.map(record => record.value.seq), [1, 2, 3, 4]);

    const logPolicyOld = new Date(Date.now() - 20 * DAY_MS);
    await appendRuntimeRecord(root, RUNTIME_LOG_POLICY, { v: 1, at: logPolicyOld.toISOString() }, { now: logPolicyOld });
    const oldLogName = `plugin-${logPolicyOld.toISOString().slice(0, 10)}.jsonl`;
    assert.ok(existsSync(join(root, '.runtime', oldLogName)));
    await pruneRuntimeFiles(root, RUNTIME_LOG_POLICY, new Date());
    assert.equal(existsSync(join(root, '.runtime', oldLogName)), false, '运行日志默认保留 14 天');
  });

  // .runtime 是指向根外的目录链接：写失败、读失败，绝不读写根外。
  await withRoot('dsh-obs-linkdir-', async (root) => {
    const outside = await mkdtemp(join(tmpdir(), 'dsh-obs-outside-'));
    try {
      await mkdir(root, { recursive: true });
      const entries = [makeEntry('m-pub01', '发布流程', '灰度发布流程：先看监控再回滚')];
      await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
      await symlink(outside, join(root, '.runtime'), process.platform === 'win32' ? 'junction' : 'dir');
      const wrote = await recordRecallInjection({
        root, sessionId: 's', turnId: 't', callId: 'c', renderedText: 'x', entries: [{ id: 'm-pub01' }],
      });
      assert.equal(wrote, false);
      assert.deepEqual(await readdir(outside), []);
      const tel = await getTelemetry({ root });
      assert.equal(tel.ok, false);
      assert.equal(tel.turns.length, 0);
      // 工具不因遥测失败而失败。
      const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(tool => [tool.name, tool]));
      const res = await tools.memory_recall.execute({ query: '发布流程' }, fakeExec('s1', 't1', 'call-1'));
      assert.ok(res.items.length >= 1);
      assert.deepEqual(await readdir(outside), []);
    }
    finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  // 日志文件本身被换成符号链接：不跟随（创建失败时跳过该子断言集）。
  await withRoot('dsh-obs-linkfile-', async (root) => {
    await mkdir(join(root, '.runtime'), { recursive: true });
    const outside = await mkdtemp(join(tmpdir(), 'dsh-obs-outside-file-'));
    const outsideFile = join(outside, 'outside.jsonl');
    try {
      await writeFile(outsideFile, `${JSON.stringify({
        v: 1, t: 'call', at: new Date().toISOString(), s: 'hash',
        turn: 'evil', call: { callId: 'evil', at: new Date().toISOString(), kind: 'auto_recall', memoryTokens: 999, returnedCount: 1 },
      })}\n`, 'utf8');
      const before = await readFile(outsideFile, 'utf8');
      try {
        await symlink(outsideFile, join(root, '.runtime', `telemetry-${todayUtc()}.jsonl`), 'file');
      }
      catch {
        return; // 当前环境不允许创建文件符号链接：其余用例覆盖目录链接。
      }
      const wrote = await recordRecallInjection({
        root, sessionId: 's', turnId: 't', callId: 'c', renderedText: 'x', entries: [{ id: 'm-1' }],
      });
      assert.equal(wrote, false);
      assert.equal(await readFile(outsideFile, 'utf8'), before, '不得写入链接目标');
      const tel = await getTelemetry({ root });
      assert.equal(tel.ok, true);
      assert.equal(tel.turns.length, 0, '不得读取链接目标内容');
      assert.equal(await readFile(outsideFile, 'utf8'), before);
    }
    finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- 运行日志

test('2.6·运行日志：脱敏、过滤、分页、预算优先保留告警与最新', async () => {
  await withRoot('dsh-obs-runtime-log-', async (root) => {
    const base = Date.now();
    const at = offset => new Date(base + offset).toISOString();
    const secret = 'sk-proj-ABCDEF1234567890';
    await logRuntimeEvent(root, {
      level: 'info', category: 'recall', event: 'recall.skip', at: at(-1000),
      message: `无需回忆 password=${secret} path C:\\Users\\alice\\secret.txt`,
      data: {
        value: '正文不应落盘', password: 'p', count: 3,
        path: 'C:\\Users\\alice\\secret.txt',
        nested: { content: 'x', n: 1 },
      },
      sessionId: 'raw-session-id',
    });
    await logRuntimeEvent(root, {
      level: 'warn', category: 'embedding', event: 'embedding.degraded', at: at(0),
      message: '向量模型不可用，降级为确定性召回', data: { reason: 'timeout' },
    });
    await logRuntimeEvent(root, {
      level: 'error', category: 'archive', event: 'archive.failed', at: at(1000),
      message: '归档失败', data: { attempt: 1 },
    });
    for (let index = 0; index < 8; index += 1) {
      await logRuntimeEvent(root, {
        level: 'info', category: 'tools', event: 'tool.call', at: at(2000 + index),
        message: '普通日志', data: { index },
      });
    }
    const all = await readRuntimeLogs(root, { limit: 50 });
    assert.equal(all.entries.length, 11);
    assert.equal(all.hasMore, false);
    assert.equal(all.truncated, false);
    assert.equal(all.estimatedTokens, countTokens(JSON.stringify(all, null, 2)));
    assert.ok(all.entries.every((entry, index) => index === 0 || all.entries[index - 1].at >= entry.at));
    const text = JSON.stringify(all);
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes('正文不应落盘'));
    assert.ok(!text.includes('alice'));
    assert.ok(!text.includes('raw-session-id'));
    const recallEntry = all.entries.find(entry => entry.event === 'recall.skip');
    assert.ok(recallEntry);
    assert.ok(recallEntry.message.includes('[已脱敏]'));
    assert.ok(recallEntry.message.includes('<path>'));
    assert.equal(recallEntry.sessionId, hashSessionId('raw-session-id'));
    assert.equal(recallEntry.data.value, undefined);
    assert.equal(recallEntry.data.password, undefined);
    assert.equal(recallEntry.data.count, 3);
    assert.equal(recallEntry.data.path, '<path>');
    assert.equal(recallEntry.data.nested.content, undefined);
    assert.equal(recallEntry.data.nested.n, 1);

    const warnOnly = await readRuntimeLogs(root, { level: 'warn' });
    assert.equal(warnOnly.entries.length, 1);
    assert.equal(warnOnly.entries[0].event, 'embedding.degraded');
    const errorOnly = await readRuntimeLogs(root, { level: 'error' });
    assert.equal(errorOnly.entries.length, 1);
    const recallOnly = await readRuntimeLogs(root, { category: 'recall' });
    assert.equal(recallOnly.entries.length, 1);
    assert.equal(recallOnly.entries[0].category, 'recall');

    await assert.rejects(() => readRuntimeLogs(root, { level: 'debug' }), TypeError);
    await assert.rejects(() => readRuntimeLogs(root, { category: 'bogus' }), TypeError);
    await assert.rejects(() => readRuntimeLogs(root, { cursor: 'bad!!' }), TypeError);
    const fallbackLimit = await readRuntimeLogs(root, { limit: 0 });
    assert.equal(fallbackLimit.entries.length, 11, '非法 limit 回落默认 20');

    // 游标分页不重不漏。
    const collected = [];
    let cursor;
    let guard = 0;
    for (;;) {
      const page = await readRuntimeLogs(root, { limit: 3, ...(cursor === undefined ? {} : { cursor }) });
      collected.push(...page.entries.map(entry => `${entry.at}|${entry.event}|${entry.message}`));
      if (!page.hasMore)
        break;
      cursor = page.nextCursor;
      guard += 1;
      assert.ok(guard < 20);
    }
    assert.equal(collected.length, 11);
    assert.equal(new Set(collected).size, 11);

    // 配置变更对预算的观测。
    await logRuntimeEvent(root, { level: 'info', category: 'config', event: 'config.saved', message: '配置已保存', at: at(5000) });
    assert.equal((await readRuntimeLogs(root, { category: 'config' })).entries.length, 1);
  });

  // 预算截断：error/warn 与最新优先。
  await withRoot('dsh-obs-log-budget-', async (root) => {
    const base = Date.now();
    const old = new Date(base - 60_000).toISOString();
    await logRuntimeEvent(root, { level: 'error', category: 'archive', event: 'archive.failed', message: '归档阶段发生严重失败', at: old, data: { huge: 'x'.repeat(50) } });
    await logRuntimeEvent(root, { level: 'warn', category: 'embedding', event: 'embedding.degraded', message: '向量模型降级到词面召回', at: old });
    for (let index = 0; index < 12; index += 1) {
      await logRuntimeEvent(root, {
        level: 'info', category: 'tools', event: 'tool.call',
        at: new Date(base + index * 1000).toISOString(),
        message: `普通信息${index}：${'较长填充文本'.repeat(20)}`,
        data: { index, detail: 'd'.repeat(40) },
      });
    }
    const page = await readRuntimeLogs(root, { limit: 20 });
    assert.ok(page.entries.length >= 1);
    assert.ok(page.estimatedTokens <= 800, `默认预算≤800（实际 ${page.estimatedTokens}）`);
    assert.equal(page.estimatedTokens, countTokens(JSON.stringify(page, null, 2)));
    assert.equal(page.hasMore, true);
    assert.equal(page.truncated, true);
    assert.ok(page.nextCursor);
    assert.ok(page.entries.some(entry => entry.level === 'error'), '预算紧张也必须保留 error');
    assert.ok(page.entries.some(entry => entry.level === 'warn'), '预算紧张也必须保留 warn');
    // 最新一条信息必须保留（error/warn 之外优先最新）。
    assert.ok(page.entries.some(entry => entry.level === 'info' && entry.data?.index === 11));
    assert.ok(!page.entries.some(entry => entry.level === 'info' && entry.data?.index === 0), '最旧的 info 先被裁掉');
    assert.ok(page.entries.every((entry, index) => index === 0 || page.entries[index - 1].at >= entry.at));

    const larger = await readRuntimeLogs(root, { limit: 50 });
    assert.ok(larger.estimatedTokens <= 2000, `上限≤2000（实际 ${larger.estimatedTokens}）`);
    assert.equal(larger.estimatedTokens, countTokens(JSON.stringify(larger, null, 2)));
    assert.ok(larger.entries.length > page.entries.length);
  });

  // 旧 .debug.log 句柄桥接：旧日志照写，新日志结构化可查（debug 不刷运行日志）。
  await withRoot('dsh-obs-bridge-', async (root) => {
    const received = [];
    const inner = {
      path: join(root, '.debug.log'),
      debug: (message, data) => received.push(['debug', message, data]),
      info: (message, data) => received.push(['info', message, data]),
      warn: (message, data) => received.push(['warn', message, data]),
      error: (message, data) => received.push(['error', message, data]),
    };
    const bridged = bridgePluginLogger(root, inner);
    assert.equal(bridged.path, inner.path);
    bridged.debug('配置读取', { theme: 'paper' });
    bridged.info('自动归档已启用');
    bridged.warn('自动导入失败', { message: 'boom', value: '正文' });
    bridged.error('归档失败', { attempt: 2 });
    assert.equal(received.length, 4);
    assert.deepEqual(received.map(item => item[0]), ['debug', 'info', 'warn', 'error']);
    const page = await readRuntimeLogs(root, { limit: 10 });
    assert.equal(page.entries.length, 3, 'debug 仅保留在旧日志');
    const levels = page.entries.map(entry => entry.level);
    assert.ok(levels.includes('info'));
    assert.ok(levels.includes('warn'));
    assert.ok(levels.includes('error'));
    assert.ok(page.entries.some(entry => entry.category === 'import' && entry.level === 'warn'));
    assert.ok(page.entries.some(entry => entry.category === 'archive' && entry.level === 'info'));
    assert.ok(!JSON.stringify(page).includes('正文'));
    assert.ok(page.entries.every(entry => entry.event.endsWith('.host')));
  });
});

// ---------------------------------------------------------------- 工具：渐进预算

test('2.6·memory_recall：默认3/标准8/弹性12、预算标记、游标分页与只读', async () => {
  await withRoot('dsh-obs-recall-', async (root) => {
    await seedLibrary(root, { entries: publishCorpus(25) });
    const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(tool => [tool.name, tool]));
    const recall = tools.memory_recall;
    const before = await readdir(root);
    const indexBefore = await readFile(join(root, 'INDEX.md'), 'utf8');

    const def = await recall.execute({ query: '发布流程' });
    assert.equal(def.items.length, 3);
    assert.equal(def.tier, 'default');
    assert.equal(def.budget_tokens, 800);
    assert.equal(def.hard_cap_tokens, 3000);
    assert.equal(def.has_more, true);
    assert.equal(def.hasMore, true);
    assert.equal(def.truncated, true);
    assert.ok(def.next_cursor);
    assert.equal(def.next_cursor, def.nextCursor);
    assert.ok(def.estimated_tokens <= 800);
    assert.equal(def.estimated_tokens, countTokens(JSON.stringify(def, null, 2)));
    assert.equal(def.total > 12, true);
    for (const item of def.items) {
      assert.deepEqual(Object.keys(item).sort(), ['id', 'match', 'score', 'strength', 'summary', 'topic']);
      assert.ok(Array.from(item.summary).length <= 120);
    }
    assert.ok(def.items.some(item => item.summary.endsWith('…')), '长摘要应紧凑截断并标记');

    const standard = await recall.execute({ query: '发布流程', tier: 'standard' });
    assert.equal(standard.tier, 'standard');
    assert.equal(standard.budget_tokens, 1500);
    assert.equal(standard.items.length, 8);
    assert.ok(standard.estimated_tokens <= 1500);
    assert.equal(standard.estimated_tokens, countTokens(JSON.stringify(standard, null, 2)));

    const elastic = await recall.execute({ query: '发布流程', tier: 'elastic' });
    assert.equal(elastic.tier, 'elastic');
    assert.equal(elastic.budget_tokens, 2400);
    assert.equal(elastic.items.length, 12);
    assert.ok(elastic.estimated_tokens <= 2400);
    assert.ok(elastic.estimated_tokens < 3000, '绝不突破 3000 硬顶');

    const clamped = await recall.execute({ query: '发布流程', limit: 999 });
    assert.equal(clamped.tier, 'standard');
    assert.equal(clamped.items.length, 8);
    assert.equal(clamped.truncated, true);
    assert.ok(clamped.hint.includes('elastic'));

    const clampedElastic = await recall.execute({ query: '发布流程', tier: 'elastic', limit: 999 });
    assert.equal(clampedElastic.items.length, 12);

    const five = await recall.execute({ query: '发布流程', limit: 5 });
    assert.equal(five.tier, 'standard');
    assert.equal(five.items.length, 5);

    // 游标分页取完全部合格候选：不重不漏、顺序稳定、每页预算内。
    const seen = [];
    let cursor;
    let guard = 0;
    let finalPage;
    for (;;) {
      const page = await recall.execute({ query: '发布流程', tier: 'elastic', ...(cursor === undefined ? {} : { cursor }) });
      assert.ok(page.estimated_tokens <= 2400);
      assert.equal(page.estimated_tokens, countTokens(JSON.stringify(page, null, 2)));
      seen.push(...page.items.map(item => item.id));
      finalPage = page;
      if (!page.has_more)
        break;
      cursor = page.next_cursor;
      guard += 1;
      assert.ok(guard < 10);
    }
    assert.equal(seen.length, def.total);
    assert.equal(new Set(seen).size, def.total);
    assert.equal(finalPage.has_more, false);
    assert.equal(finalPage.next_cursor, null);
    assert.equal(finalPage.nextCursor, null);
    assert.equal(finalPage.truncated, finalPage.returned < finalPage.total);

    const offsetPage = await recall.execute({ query: '发布流程', tier: 'elastic', offset: 12 });
    assert.deepEqual(offsetPage.items.map(item => item.id), seen.slice(12, 24));
    await assert.rejects(() => recall.execute({ query: '发布流程', offset: 12, cursor: def.next_cursor }), RangeError);
    await assert.rejects(() => recall.execute({ query: '另一个查询', cursor: def.next_cursor }), TypeError);
    await assert.rejects(() => recall.execute({ query: '发布流程', cursor: 'bad!!' }), TypeError);
    await assert.rejects(() => recall.execute({ query: '发布流程', offset: -1 }), RangeError);
    await assert.rejects(() => recall.execute({ query: '' }), TypeError);
    const invalidTier = await recall.execute({ query: '发布流程' });
    assert.equal(invalidTier.tier, 'default');
    await assert.rejects(() => recall.execute({ query: '发布流程', tier: 'huge' }), TypeError);

    // 直接调用（无 exec）保持只读：不产生 .runtime / hits，不修改任何记忆文件。
    assert.deepEqual((await readdir(root)).sort(), before.sort());
    assert.equal(existsSync(join(root, '.runtime')), false);
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), indexBefore);
    if (validateJsonSchemaValue !== null) {
      assert.deepEqual(validateJsonSchemaValue(recall.output.schema, def), []);
      assert.deepEqual(validateJsonSchemaValue(recall.output.schema, standard), []);
    }
  });
});

test('2.6·memory_read_entry：整条输出预算 1200/4800/9600、offset/cursor 续读且不静默', async () => {
  await withRoot('dsh-obs-read-', async (root) => {
    const longValue = '记忆正文🚀'.repeat(3000) + 'END';
    const longReason = '因为需要长期保留'.repeat(400) + 'TAIL';
    const entries = [
      makeEntry('m-long', '长条目', '长正文测试摘要', { tags: ['长文', '细节', '配置'] }),
      makeEntry('m-short', '短条目', '短正文测试摘要', { tags: ['短', '测试'] }),
    ];
    await seedLibrary(root, {
      entries,
      bodies: [
        bodyOf(entries[0], longValue, longReason),
        bodyOf(entries[1], '短正文', '短理由'),
      ],
    });
    const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(tool => [tool.name, tool]));
    const read = tools.memory_read_entry;

    const def = await read.execute({ id: 'm-long' });
    assert.equal(def.found, true);
    assert.equal(def.id, 'm-long');
    assert.equal(def.tier, 'default');
    assert.equal(def.budget_tokens, 1200);
    assert.equal(def.has_more, true);
    assert.equal(def.hasMore, true);
    assert.equal(def.truncated, true);
    assert.ok(def.next_cursor);
    assert.ok(def.value.length > 0);
    assert.ok(def.estimated_tokens <= 1200, `default 页应≤1200（实际 ${def.estimated_tokens}）`);
    assert.equal(def.estimated_tokens, countTokens(JSON.stringify(def, null, 2)));
    assert.equal(def.offset, 0);
    assert.equal(typeof def.next_offset, 'number');

    const collect = async (firstPage, tier) => {
      let value = firstPage?.value ?? '';
      let reason = firstPage?.reason ?? '';
      let page = firstPage;
      let cursor = firstPage ? firstPage.next_cursor : undefined;
      let pages = firstPage ? 1 : 0;
      while (page && page.has_more) {
        assert.ok(cursor);
        assert.ok(page.truncated);
        page = await read.execute({ id: 'm-long', tier, cursor });
        assert.ok(page.estimated_tokens <= ({ default: 1200, standard: 4800, elastic: 9600 })[tier]);
        assert.equal(page.estimated_tokens, countTokens(JSON.stringify(page, null, 2)));
        value += page.value;
        reason += page.reason;
        cursor = page.next_cursor;
        pages += 1;
        assert.ok(pages < 80, '分页不应无限循环');
      }
      return { value, reason, pages, final: page };
    };

    const defAll = await collect(def, 'default');
    assert.equal(defAll.value, longValue);
    assert.equal(defAll.reason, longReason);
    assert.equal(defAll.final.has_more, false);
    assert.equal(defAll.final.next_cursor, null);
    assert.equal(defAll.final.nextCursor, null);
    assert.equal(defAll.final.truncated, false);
    assert.ok(defAll.pages > 2);

    const standard = await read.execute({ id: 'm-long', tier: 'standard' });
    assert.equal(standard.tier, 'standard');
    assert.equal(standard.budget_tokens, 4800);
    assert.ok(standard.estimated_tokens <= 4800);
    assert.ok(standard.estimated_tokens > 1200);
    assert.ok(standard.value.length > def.value.length);
    const stdAll = await collect(standard, 'standard');
    assert.equal(stdAll.value, longValue);
    assert.equal(stdAll.reason, longReason);
    assert.ok(stdAll.pages < defAll.pages);

    const elastic = await read.execute({ id: 'm-long', tier: 'elastic' });
    assert.equal(elastic.tier, 'elastic');
    assert.equal(elastic.budget_tokens, 9600);
    assert.ok(elastic.estimated_tokens <= 9600);
    assert.ok(elastic.estimated_tokens > 4800);
    assert.ok(elastic.value.length > standard.value.length);
    const elasticAll = await collect(elastic, 'elastic');
    assert.equal(elasticAll.value, longValue);
    assert.equal(elasticAll.reason, longReason);
    assert.ok(elasticAll.pages <= stdAll.pages);

    // offset 续读：从默认页下一个位置开始，应得到相同的剩余内容。
    const viaOffset = await read.execute({ id: 'm-long', offset: def.next_offset });
    assert.equal(viaOffset.estimated_tokens <= 1200, true);
    assert.equal(viaOffset.has_more, true);
    const offsetAll = await collect(viaOffset, 'default');
    assert.equal(def.value + offsetAll.value, longValue);
    await assert.rejects(
      () => read.execute({ id: 'm-long', offset: def.next_offset + 1, cursor: def.next_cursor }),
      RangeError,
    );
    await assert.rejects(() => read.execute({ id: 'm-long', offset: -5 }), RangeError);
    await assert.rejects(() => read.execute({ id: 'm-long', offset: 1_000_000 }), RangeError);
    await assert.rejects(() => read.execute({ id: 'm-long', cursor: 'bad!!' }), TypeError);
    await assert.rejects(() => read.execute({ id: 'm-short', cursor: def.next_cursor }), TypeError);
    await assert.rejects(() => read.execute({ id: 'm-long', tier: 'huge' }), TypeError);

    // 小条目一页完整返回，不强制截断。
    const short = await read.execute({ id: 'm-short' });
    assert.equal(short.found, true);
    assert.equal(short.value, '短正文');
    assert.equal(short.reason, '短理由');
    assert.equal(short.summary, '短正文测试摘要');
    assert.equal(short.has_more, false);
    assert.equal(short.truncated, false);
    assert.equal(short.next_cursor, null);
    assert.ok(short.estimated_tokens <= 1200);
    assert.equal(short.estimated_tokens, countTokens(JSON.stringify(short, null, 2)));

    const missing = await read.execute({ id: 'm-absent' });
    assert.equal(missing.found, false);
    assert.deepEqual(missing.tags, []);
    assert.equal(missing.has_more, false);
    assert.equal(missing.next_cursor, null);
    await assert.rejects(() => read.execute({ id: '' }), TypeError);

    // 直接调用不写运行期目录。
    assert.equal(existsSync(join(root, '.runtime')), false);
    if (validateJsonSchemaValue !== null) {
      assert.deepEqual(validateJsonSchemaValue(read.output.schema, def), []);
      assert.deepEqual(validateJsonSchemaValue(read.output.schema, short), []);
      assert.deepEqual(validateJsonSchemaValue(read.output.schema, missing), []);
    }
  });
});

// ---------------------------------------------------------------- 工具：日志/回执/遥测整合

test('2.6·memory_logs / memory_use / memory_status 与工具调用遥测整合', async () => {
  await withRoot('dsh-obs-tools-', async (root) => {
    const fresh = new Date().toISOString();
    const entries = [
      makeEntry('m-use1', '发布方式', '每周三灰度发布', { tags: ['发布', '灰度', '周三'], lastReinforcedAt: fresh, createdAt: fresh }),
      makeEntry('m-int1', '发布流程', '灰度发布流程：先看监控再回滚', { tags: ['发布', '灰度', '回滚'], lastReinforcedAt: fresh, createdAt: fresh }),
    ];
    await seedLibrary(root, { entries, bodies: [bodyOf(entries[1], '灰度发布流程正文：先看监控再回滚', '来自发布复盘')] });
    const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(tool => [tool.name, tool]));
    const logsTool = tools.memory_logs;
    const useTool = tools.memory_use;
    assert.ok(logsTool && useTool);

    // ---- memory_logs：只读、过滤、错误输入、遥测计费 ----
    await logRuntimeEvent(root, { level: 'warn', category: 'embedding', event: 'embedding.degraded', message: '向量失败', at: new Date(Date.now() - 1000).toISOString() });
    await logRuntimeEvent(root, { level: 'info', category: 'recall', event: 'recall.zero', message: '零注入', at: new Date().toISOString() });
    const warnLogs = await logsTool.execute({ level: 'warn' });
    assert.deepEqual(Object.keys(warnLogs).sort(), ['entries', 'estimatedTokens', 'hasMore', 'nextCursor', 'truncated']);
    assert.equal(warnLogs.entries.length, 1);
    assert.equal(warnLogs.entries[0].event, 'embedding.degraded');
    assert.equal(warnLogs.estimatedTokens, countTokens(JSON.stringify(warnLogs, null, 2)));
    assert.equal(warnLogs.hasMore, false);
    assert.equal(warnLogs.nextCursor, null);
    const recallLogs = await logsTool.execute({ category: 'recall' });
    assert.equal(recallLogs.entries.length, 1);
    assert.equal(recallLogs.entries[0].event, 'recall.zero');
    const fallbackLimit = await logsTool.execute({ limit: 0 });
    assert.equal(fallbackLimit.entries.length, 2);
    await assert.rejects(() => logsTool.execute({ level: 'debug' }), TypeError);
    await assert.rejects(() => logsTool.execute({ category: 'bogus' }), TypeError);
    await assert.rejects(() => logsTool.execute({ cursor: 'bad!!' }), TypeError);

    const logsArgs = {};
    const logsExec = fakeExec('session-logs', 'turn-logs', 'call-logs');
    const logsResult = await logsTool.execute(logsArgs, logsExec);
    assert.equal(logsResult.entries.length, 2);
    // 调用后运行日志条数不因 memory_logs 自身增加。
    assert.equal((await readRuntimeLogs(root, { limit: 50 })).entries.length, 2);

    // ---- memory_use：回执、confirmed 命中、不改 INDEX/正文、不因未知 id 报错 ----
    const indexBefore = await readFile(join(root, 'INDEX.md'), 'utf8');
    const useExec = fakeExec('session-use', 'turn-use', 'call-use');
    const used = await useTool.execute({ ids: ['m-use1', 'm-missing', 'm-use1'] }, useExec);
    assert.deepEqual(used, { ok: true, recorded: 1, ignored: 1, duplicate: false, ids: ['m-use1'] });
    const duplicated = await useTool.execute({ ids: ['m-use1'] }, fakeExec('session-use', 'turn-use', 'call-use-dup'));
    assert.deepEqual(duplicated, { ok: true, recorded: 0, ignored: 0, duplicate: true, ids: ['m-use1'] });
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), indexBefore);
    const runtimeNames = await readdir(join(root, '.runtime'));
    const usedFile = runtimeNames.find(name => name.startsWith('used-'));
    assert.ok(usedFile);
    const usedRaw = await readFile(join(root, '.runtime', usedFile), 'utf8');
    assert.ok(usedRaw.includes('m-use1'));
    assert.ok(!usedRaw.includes('灰度发布流程正文'));
    assert.ok(!usedRaw.includes('m-missing'));
    // 规范使用记录（.runtime/usage/usage-*.jsonl）同步落盘，供归档/评测消费。
    const usageDirNames = await readdir(join(root, '.runtime', 'usage'));
    const usageFile = usageDirNames.find(name => name.startsWith('usage-'));
    assert.ok(usageFile);
    const usageRaw = await readFile(join(root, '.runtime', 'usage', usageFile), 'utf8');
    assert.ok(usageRaw.includes('m-use1'));
    assert.ok(usageRaw.includes('"source":"receipt"'));
    assert.ok(!usageRaw.includes('灰度发布流程正文'));
    const receipts = await readUsageReceipts(root);
    assert.equal(receipts.length, 1);
    assert.deepEqual(receipts[0].ids, ['m-use1']);
    assert.equal(receipts[0].ignored, 1);
    assert.equal(receipts[0].sessionId, hashSessionId('session-use'));
    assert.equal(receipts[0].turnId, 'turn-use');

    const hitSessions = await readdir(join(root, 'hits'));
    assert.equal(hitSessions.length, 1);
    assert.equal(hitSessions[0].length, 32);
    const hitHours = await readdir(join(root, 'hits', hitSessions[0]));
    assert.ok(hitHours.length >= 1);
    const hitText = await readFile(join(root, 'hits', hitSessions[0], hitHours[0]), 'utf8');
    assert.ok(hitText.includes('m-use1'));
    assert.ok(hitText.includes('confirmed'));
    assert.ok(!hitText.includes('m-missing'));
    assert.equal(hitText.split('m-use1').length - 1, 1, '重复回执幂等，不重复写 confirmed 命中');

    await assert.rejects(() => useTool.execute({ ids: [] }), TypeError);
    await assert.rejects(() => useTool.execute({ ids: [''] }), TypeError);
    await assert.rejects(() => useTool.execute({ ids: 'm-use1' }), TypeError);
    await assert.rejects(
      () => useTool.execute({ ids: [] }, fakeExec('session-use', 'turn-use', 'call-use-error')),
      TypeError,
    );

    // ---- memory_status 附带最近告警计数 ----
    await logRuntimeEvent(root, { level: 'error', category: 'archive', event: 'archive.failed', message: '归档失败' });
    const status = await tools.memory_status.execute();
    assert.equal(typeof status.recentWarnings, 'number');
    assert.equal(typeof status.recentErrors, 'number');
    assert.ok(status.recentWarnings >= 1);
    assert.ok(status.recentErrors >= 1);

    // ---- 遥测：工具调用逐个计费 ----
    const telemetry = await getTelemetry({ root, limit: 50 });
    const logsTurn = telemetry.turns.find(turn => turn.turnId === 'turn-logs');
    assert.ok(logsTurn);
    assert.equal(logsTurn.calls.length, 1);
    assert.equal(logsTurn.calls[0].kind, 'tool_logs');
    assert.equal(logsTurn.calls[0].returnedCount, 2);
    assert.equal(
      logsTurn.calls[0].memoryTokens,
      countTokens(JSON.stringify(logsResult, null, 2)) + estimateToolCallOverhead('memory_logs', logsArgs),
    );
    const useTurn = telemetry.turns.find(turn => turn.turnId === 'turn-use');
    assert.ok(useTurn);
    const ack = useTurn.calls.find(call => call.callId === 'call-use');
    assert.ok(ack);
    assert.equal(ack.kind, 'tool_ack');
    assert.equal(ack.returnedCount, 1);
    assert.deepEqual(ack.ids, ['m-use1']);
    assert.equal(
      ack.memoryTokens,
      countTokens(JSON.stringify(used, null, 2)) + estimateToolCallOverhead('memory_use', { ids: ['m-use1', 'm-missing', 'm-use1'] }),
    );
    const errored = useTurn.calls.find(call => call.callId === 'call-use-error');
    assert.ok(errored);
    assert.equal(errored.returnedCount, 0);
    assert.ok(typeof errored.error === 'string' && errored.error.length > 0);
    assert.ok(!errored.error.includes('问题原文'));

    // ---- 一轮完整流程：自动注入 + recall + read + logs + ack 同一轮聚合 ----
    const rendered = JSON.stringify({ kind: 'memory-context', memories: [{ id: 'm-int1', topic: '发布流程', summary: '灰度发布流程' }] });
    const turnId = 'turn-int';
    const injection = await recordRecallInjection({
      root, sessionId: 'sess-int', turnId, callId: 'int-auto', at: new Date().toISOString(),
      query: '发布流程 细节', renderedText: rendered, entries: [{ id: 'm-int1' }], durationMs: 4,
    });
    assert.equal(injection, true);
    const execFor = callId => fakeExec('sess-int', turnId, callId);
    const recallArgs = { query: '发布流程', limit: 3 };
    const recallResult = await tools.memory_recall.execute(recallArgs, execFor('int-recall'));
    const readArgs = { id: 'm-int1' };
    const readResult = await tools.memory_read_entry.execute(readArgs, execFor('int-read'));
    const logsArgs2 = { limit: 5 };
    const logsResult2 = await logsTool.execute(logsArgs2, execFor('int-logs'));
    const useArgs = { ids: ['m-int1'] };
    const useResult = await useTool.execute(useArgs, execFor('int-ack'));

    const tel = await getTelemetry({ root, limit: 50 });
    const intTurn = tel.turns.find(turn => turn.turnId === turnId);
    assert.ok(intTurn);
    assert.equal(intTurn.sessionId, hashSessionId('sess-int'));
    assert.equal(intTurn.decision, 'injected');
    assert.equal(intTurn.trigger, 'mixed');
    assert.equal(intTurn.queryPreview, '发布流程 细节');
    assert.equal(intTurn.calls.length, 5);
    assert.deepEqual(intTurn.calls.map(call => call.kind), ['auto_recall', 'tool_recall', 'tool_read', 'tool_logs', 'tool_ack']);
    const expected = [
      countTokens(rendered),
      countTokens(JSON.stringify(recallResult, null, 2)) + estimateToolCallOverhead('memory_recall', recallArgs),
      countTokens(JSON.stringify(readResult, null, 2)) + estimateToolCallOverhead('memory_read_entry', readArgs),
      countTokens(JSON.stringify(logsResult2, null, 2)) + estimateToolCallOverhead('memory_logs', logsArgs2),
      countTokens(JSON.stringify(useResult, null, 2)) + estimateToolCallOverhead('memory_use', useArgs),
    ];
    assert.deepEqual(intTurn.calls.map(call => call.memoryTokens), expected);
    assert.equal(intTurn.totals.memoryTokens, expected.reduce((sum, value) => sum + value, 0));
    assert.equal(intTurn.totals.calls, 5);
    assert.equal(intTurn.totals.returnedCount, intTurn.calls.reduce((sum, call) => sum + call.returnedCount, 0));
    assert.equal(tel.summary.calls, tel.turns.reduce((sum, turn) => sum + turn.totals.calls, 0));
    if (validateJsonSchemaValue !== null) {
      assert.deepEqual(validateJsonSchemaValue(logsTool.output.schema, logsResult), []);
      assert.deepEqual(validateJsonSchemaValue(useTool.output.schema, used), []);
    }
  });
});

// ---------------------------------------------------------------- HTTP 路由

test('2.6·GET /plugins/dsh-memory/telemetry：同源、GET only、参数校验、分页与脱敏', async () => {
  await withRoot('dsh-obs-http-', async (root) => {
    await mkdir(root, { recursive: true });
    const nowMs = Date.now();
    const bodySentinel = 'SECRET_BODY_SHOULD_NOT_LEAK';
    const rendered = `记忆注入块 ${bodySentinel}`;
    await recordRecallInjection({
      root, sessionId: 'http-session', turnId: 'http-turn-1', callId: 'http-auto-1',
      at: new Date(nowMs - 120_000).toISOString(), query: '发布流程 怎么灰度',
      renderedText: rendered, entries: [{ id: 'm-1' }, { id: 'm-2' }], durationMs: 8,
    });
    await recordRecallInjection({
      root, sessionId: 'http-session', turnId: 'http-turn-2', callId: 'http-auto-2',
      at: new Date(nowMs - 60_000).toISOString(), query: '我的密码是 secret123',
      renderedText: rendered, entries: [{ id: 'm-3' }],
    });
    await recordRecallInjection({
      root, sessionId: 'http-session', turnId: 'http-turn-old', callId: 'http-auto-old',
      at: new Date(nowMs - 3 * DAY_MS).toISOString(), query: '旧问题',
      renderedText: rendered, entries: [{ id: 'm-4' }],
    });

    const context = makeContext();
    apply(context.ctx, {
      memory_root: root, allow_unsafe_root: true, auto_archive: false,
      auto_import: false, auto_recall: false, auto_extract: false,
    });
    try {
      const route = context.routes.get(TELEMETRY_PATH);
      assert.ok(route && typeof route.handler === 'function', '遥测路由必须注册');
      const call = async (url, headers = {}) => {
        const res = makeResponse();
        await route.handler(getRequest(url, headers), res);
        return { status: res.statusCode, json: res.json };
      };

      const ok = await call('/plugins/dsh-memory/telemetry');
      assert.equal(ok.status, 200);
      assert.equal(ok.json.ok, true);
      assert.equal(typeof ok.json.generatedAt, 'string');
      assert.deepEqual(ok.json.thresholds, { warn: 3000, danger: 6000 });
      assert.equal(ok.json.retentionDays, 30);
      assert.deepEqual(Object.keys(ok.json.summary).sort(), ['calls', 'estimated', 'memoryTokens', 'over3000', 'over6000', 'turns']);
      assert.equal(ok.json.summary.turns, 3);
      assert.equal(ok.json.turns[0].turnId, 'http-turn-2');
      assert.equal(ok.json.turns[0].queryPreview, '[已脱敏]');
      assert.equal(ok.json.turns[1].queryPreview, '发布流程 怎么灰度');
      assert.equal(ok.json.hasMore, false);
      assert.equal(ok.json.nextCursor, null);
      const serialized = JSON.stringify(ok.json);
      assert.ok(!serialized.includes(bodySentinel), '响应不得包含注入正文');
      assert.ok(!serialized.includes('{{PASSWORD'));
      assert.ok(!serialized.includes('http-session'), '不返回原始 sessionId');
      assert.equal(ok.json.turns[0].sessionId, hashSessionId('http-session'));
      assert.equal(typeof ok.json.turns[0].calls[0].memoryTokens, 'number');
      assert.equal(ok.json.turns[0].totals.memoryTokens, ok.json.turns[0].calls.reduce((sum, c) => sum + c.memoryTokens, 0));

      const days = await call('/plugins/dsh-memory/telemetry?days=1&limit=10');
      assert.equal(days.status, 200);
      assert.equal(days.json.turns.length, 2);
      assert.equal(days.json.turns.some(turn => turn.turnId === 'http-turn-old'), false);
      assert.equal(days.json.summary.turns, 2);

      const page = await call('/plugins/dsh-memory/telemetry?limit=2');
      assert.equal(page.status, 200);
      assert.equal(page.json.turns.length, 2);
      assert.equal(page.json.hasMore, true);
      assert.ok(page.json.nextCursor);
      const next = await call(`/plugins/dsh-memory/telemetry?limit=2&before=${encodeURIComponent(page.json.nextCursor)}`);
      assert.equal(next.status, 200);
      assert.equal(next.json.turns.length, 1);
      assert.equal(next.json.hasMore, false);
      assert.equal(next.json.nextCursor, null);
      assert.equal(next.json.turns[0].turnId, 'http-turn-old');

      for (const query of [
        'days=0', 'days=31', 'days=abc', 'days=1.5', 'limit=0', 'limit=101', 'limit=x',
        'before=bogus', 'days=1&days=2', 'limit=1&limit=2',
      ]) {
        const res = await call(`/plugins/dsh-memory/telemetry?${query}`);
        assert.equal(res.status, 400, `${query} 应返回 400`);
        assert.equal(res.json.ok, false);
        assert.equal(typeof res.json.problem, 'string');
        assert.ok(!res.json.problem.includes(root));
      }

      // 跨源 / DNS rebinding / 非 GET 均拒绝。
      for (const headers of [
        { host: 'evil.example:62918' },
        { host: '127.0.0.1:62918', origin: 'http://evil.example' },
        { host: '127.0.0.1:62918', origin: 'null' },
      ]) {
        const res = await call('/plugins/dsh-memory/telemetry', headers);
        assert.equal(res.status, 403);
        assert.equal(res.json.ok, false);
      }
      const localOk = await call('/plugins/dsh-memory/telemetry', { host: 'localhost:62918', origin: 'http://localhost:5173' });
      assert.equal(localOk.status, 200);

      for (const method of ['POST', 'DELETE', 'HEAD', 'PUT']) {
        const res = makeResponse();
        await route.handler({ method, url: '/plugins/dsh-memory/telemetry', headers: { host: '127.0.0.1:62918' } }, res);
        assert.equal(res.statusCode, 405, `${method} 应返回 405`);
        assert.equal(res.json.ok, false);
      }

      // 运行日志生命周期：plugin.start / stop 落盘，旧 .debug.log 仍保留。
      const lifecycle = await readRuntimeLogs(root, { category: 'lifecycle', limit: 20 });
      assert.ok(lifecycle.entries.some(entry => entry.event === 'plugin.start'), '应有 plugin.start 结构化事件');
      assert.ok(existsSync(join(root, '.debug.log')));
      const debugText = await readFile(join(root, '.debug.log'), 'utf8');
      assert.ok(debugText.includes('apply'));
      for (const dispose of [...context.disposers].reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
      context.disposers.length = 0;
      const stopped = await readRuntimeLogs(root, { category: 'lifecycle', limit: 20 });
      assert.ok(stopped.entries.some(entry => entry.event === 'plugin.stop'), '卸载应记录 plugin.stop');
    }
    finally {
      for (const dispose of [...context.disposers].reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
    }
  });
});
