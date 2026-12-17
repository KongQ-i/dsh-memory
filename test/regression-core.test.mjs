/**
 * 回归测试（从 0.7.1 的完整测试套件迁移）。
 *
 * 0.7.2 是一次大规模重写，随包只带了 17 组针对修复点的测试，覆盖不了原有契约。
 * 这里把 0.7.1 里最关键的格式与校验断言搬过来，用 0.7.3 的发行产物跑：
 * 如果重写悄悄改变了磁盘格式或拒绝规则，这些用例会失败。
 *
 * 只依赖 Node 内置模块与 dist/*.js，不需要宿主 peer 包或 TypeScript。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyQuota, checkMemoryRoot, classifyCandidates, isWithin,
  nextTransition, parseBodyDocument, parseBodyLine, parseCandidates,
  parseHitLine, parseHitLog, parseIndexTable, parsePendingDocument,
  parsePendingLine, resolveConfig, serializeBodyLine, serializeHitLine,
  serializeIndexTable, serializePendingLine,
} from '../dist/index.js';

const NOW = '2026-11-20T09:00:00.000Z';

function entry(overrides = {}) {
  return {
    id: 'm-1', file: 'facts.md', zone: 'hot', tags: ['发布', '部署', '灰度'],
    lastReinforcedAt: NOW, rep: 0, confidence: '高', pin: false,
    fadeCandidateAt: null, fadedAt: null, createdAt: NOW,
    topic: '发布方式', summary: '采用灰度发布', ...overrides,
  };
}

function bodyLine(overrides = {}) {
  return {
    id: 'm-1', key: '发布方式', value: '采用灰度发布', reason: '降低发布影响',
    tags: ['发布', '部署', '灰度'], eventAt: null, observedAt: NOW, updatedAt: NOW,
    ...overrides,
  };
}

function candidate(key = '发布方式', value = '采用灰度发布', extra = {}) {
  return {
    key, value, reason: '降低发布影响', tags: ['发布', '部署', '灰度'],
    confidence: '高', pin: false, event_at: null, ...extra,
  };
}

/* ── INDEX 表 ── */

test('回归·INDEX 表往返保留中文、竖线转义与冷区字段', () => {
  const hot = entry();
  const faded = entry({
    id: 'm-2', file: 'faded.md', zone: 'faded', tags: [], rep: 7, pin: true,
    fadeCandidateAt: '2026-10-01T00:00:00.000Z', fadedAt: '2026-10-02T00:00:00.000Z',
    topic: '含|竖线', summary: '摘要含 | 与 emoji 🚀 与全角标点。',
  });
  const text = serializeIndexTable([hot, faded]);
  assert.deepEqual(parseIndexTable(text), [hot, faded]);
  assert.deepEqual(parseIndexTable(serializeIndexTable(parseIndexTable(text))), [hot, faded]);
});

test('回归·INDEX 只有表头时解析为空', () => {
  assert.deepEqual(parseIndexTable(serializeIndexTable([])), []);
});

test('回归·INDEX 拒绝列数不足、重复 id、非法枚举与坏时间', () => {
  const good = serializeIndexTable([entry()]);
  assert.throws(() => parseIndexTable(good.replace('| 发布方式 | 采用灰度发布 |', '| 发布方式 |')));
  assert.throws(() => parseIndexTable(serializeIndexTable([entry(), entry()])));
  assert.throws(() => parseIndexTable(good.replace('| hot |', '| warm |')));
  assert.throws(() => parseIndexTable(good.replace('| 高 |', '| 很高 |')));
  assert.throws(() => parseIndexTable('not a table\n'));
});

test('回归·INDEX 冷区必须带 faded_at，热区不得残留 faded_at', () => {
  assert.throws(() => serializeIndexTable([entry({ zone: 'faded' })]));
  assert.throws(() => serializeIndexTable([entry({ fadedAt: '2026-10-02T00:00:00.000Z' })]));
});

test('回归·INDEX 单元格不得含换行或前后空格', () => {
  assert.throws(() => serializeIndexTable([entry({ summary: '第一行\n第二行' })]));
  assert.throws(() => serializeIndexTable([entry({ topic: '前后有空格 ' })]));
});

/* ── 正文 ── */

test('回归·正文往返覆盖三种 event_at 精度与特殊标点', () => {
  for (const eventAt of [null, '2026', '2026-11', '2026-11-20', '2024-02-29']) {
    const current = bodyLine({ eventAt });
    const line = serializeBodyLine(current);
    assert.ok(line.startsWith('- [m-1] [发布方式] '));
    assert.deepEqual(parseBodyLine(line), current);
  }
  const decorated = bodyLine({
    value: '内容含全角；分号、半角,逗号、"引号"、emoji 🚀 与括号（注）',
    reason: '',
  });
  assert.deepEqual(parseBodyLine(serializeBodyLine(decorated)), decorated);
});

test('回归·正文拒绝保留序列、换行与不合法 id', () => {
  assert.throws(() => serializeBodyLine(bodyLine({ value: '内容 —— 伪理由' })));
  assert.throws(() => serializeBodyLine(bodyLine({ value: '两行\n内容' })));
  assert.throws(() => serializeBodyLine(bodyLine({ id: '../m-1' })));
  assert.throws(() => parseBodyLine('- [m-1] [发布方式] 内容'));
  assert.throws(() => parseBodyLine('随便一行'));
});

test('回归·正文文档忽略空行与标题，并保留行号用于定位', () => {
  const document = `# 热区\n\n${serializeBodyLine(bodyLine())}\n\n${serializeBodyLine(bodyLine({ id: 'm-2' }))}\n`;
  assert.deepEqual(parseBodyDocument(document).map(item => item.id), ['m-1', 'm-2']);
  assert.throws(() => parseBodyDocument('# 热区\n坏行\n'), /第 2 行/);
});

/* ── hits ── */

test('回归·hits 行往返且拒绝非法枚举与分数', () => {
  const base = {
    session: 'session-a', id: 'm-1', injectedAt: NOW,
    match: 'exact', score: 4.2, clue: 'normal', stage: 'injected',
  };
  assert.deepEqual(parseHitLine(serializeHitLine(base), 'session-a'), base);
  assert.throws(() => parseHitLine(serializeHitLine(base).replace('match=exact', 'match=fuzzy'), 'session-a'));
  assert.throws(() => parseHitLine(serializeHitLine(base).replace('score=4.2', 'score=NaN'), 'session-a'));
  assert.throws(() => parseHitLine(serializeHitLine(base), '../session'));
  assert.throws(() => serializeHitLine({ ...base, score: -1 }));
});

/* ── pending ── */

test('回归·pending 行往返覆盖四种状态', () => {
  const base = {
    candidate: candidate(),
    status: { kind: 'queued' },
    queuedAt: NOW, session: 'session-a', runId: 'run-old',
  };
  const four = [
    base,
    { ...base, status: { kind: 'processing', runId: `${NOW}#1` }, runId: `${NOW}#1` },
    { ...base, status: { kind: 'consumed' } },
    { ...base, status: { kind: 'stale' } },
  ];
  for (const current of four) {
    assert.deepEqual(parsePendingLine(serializePendingLine(current)), current);
  }
  assert.deepEqual(parsePendingDocument(`# 队列\n${serializePendingLine(base)}`), [base]);
});

test('回归·pending 拒绝保留分隔符、错误段数与不合法状态', () => {
  const base = {
    candidate: candidate(), status: { kind: 'queued' },
    queuedAt: NOW, session: 'session-a', runId: 'run-old',
  };
  assert.throws(() => serializePendingLine({ ...base, candidate: candidate('k', '含 | 管道') }));
  assert.throws(() => serializePendingLine({ ...base, candidate: candidate('k', 'v', { tags: ['只有一个'] }) }));
  assert.throws(() => parsePendingLine(serializePendingLine(base).replace('queued |', 'waiting |')));
});

/* ── 候选校验 ── */

test('回归·候选校验：tags 必须 3–6 个、拒绝未知字段', () => {
  assert.doesNotThrow(() => parseCandidates({ candidates: [candidate()] }));
  assert.throws(() => parseCandidates({ candidates: [candidate('k', 'v', { tags: ['只有一个', '两个'] })] }));
  assert.throws(() => parseCandidates({ candidates: [candidate('k', 'v', { tags: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })] }));
  assert.throws(() => parseCandidates({ candidates: [{ ...candidate(), 未知字段: 1 }] }));
});

/* ── 状态机 ── */

test('回归·状态机：置顶条目被拉回热区，时钟不稳时不动', () => {
  const hot = entry({ pin: true });
  assert.equal(nextTransition(hot, { now: NOW, clockStable: true, effectiveAgeHours: 10 }), null);

  const faded = entry({
    pin: true, zone: 'faded', file: 'faded.md',
    fadeCandidateAt: NOW, fadedAt: NOW,
  });
  const change = nextTransition(faded, { now: NOW, clockStable: true, effectiveAgeHours: 10 });
  assert.equal(change?.kind, 'pin');
  assert.equal(change?.after.zone, 'hot');

  // 时钟跳变时不推进任何状态
  assert.equal(nextTransition(faded, { now: NOW, clockStable: false, effectiveAgeHours: 10 }), null);
});

/* ── 路径策略 ── */

test('回归·路径策略：网络盘与同步盘识别、包含性判定', () => {
  assert.equal(checkMemoryRoot('C:/Users/me/.dsh/memory').ok, true);
  assert.equal(checkMemoryRoot('C:/Users/me/OneDrive/memory').ok, false);
  assert.equal(checkMemoryRoot('//server/share/memory').ok, false);
  assert.equal(isWithin('C:/mem', 'a/b'), true);
  assert.equal(isWithin('C:/mem', '../outside'), false);
});

/* ── 分类与配额 ── */

test('回归·分类与配额：新候选受单批上限约束', () => {
  const config = resolveConfig({ batch_total: 2, new_per_hour: 10 });
  const classified = classifyCandidates(
    [candidate('a', '1'), candidate('b', '2'), candidate('c', '3')],
    [],
  );
  const quota = applyQuota(classified, config);
  assert.ok(quota.accepted.length <= 2);
  assert.ok(quota.deferred.length >= 1);
});