/**
 * 标签分区召回回归（方案 B / B3）：
 *
 * 分区只作「命中主题提示」：`partitionByTags` 仍返回命中标签的 pool（给面板/日志看），
 * 但 `recallWithPartitions` 的结果永远来自全库统一排序，不会因为某个 pool ≥ minSize
 * 就丢弃 pool 外的候选。这里锁死：
 * 1. 分区提示本身的边界（命中 / 不命中 / 太小 / 与 matchTags 同口径）；
 * 2. 分区命中且 pool 内有结果时，分区外仅靠摘要命中、但实质相关的条目必须能入选且排前；
 * 3. 无关条目不得因为分区或摘要碎片混入；结果与全库 `recallFromIndex` 完全一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { partitionByTags, recallFromIndex, recallWithPartitions } from '../dist/core/recall.js';
import { tokenize } from '../dist/core/tokenize.js';

const NOW = '2026-12-20T09:00:00.000Z';

function entry(overrides = {}) {
  return {
    id: 'm-1', file: 'facts.md', zone: 'hot', tags: ['发布方式'],
    lastReinforcedAt: NOW, rep: 0, confidence: '高', pin: false,
    fadeCandidateAt: null, fadedAt: null, createdAt: NOW,
    topic: '发布方式', summary: '采用灰度发布', ...overrides,
  };
}

const ENTRIES = [
  entry({ id: 'a', tags: ['发布方式'], topic: '发布方式', summary: '采用灰度发布' }),
  entry({ id: 'b', tags: ['对话约定'], topic: '回复语言', summary: '回复一律用中文' }),
  entry({ id: 'c', tags: ['对话约定'], topic: '回复节奏', summary: '回复要简洁' }),
  entry({ id: 'd', tags: ['记忆插件'], topic: '插件版本', summary: '每次改动升版本号' }),
  entry({ id: 'e', tags: ['发布方式'], topic: '回滚', summary: '出问题要能回滚' }),
  // 分区外：标签不落在「发布」分区里，只有摘要命中查询主题词。
  entry({ id: 'x', tags: ['排障'], topic: '发布流程的召回与回滚', summary: '发布流程的召回机制与回滚约定说明' }),
  // 完全无关的条目（只有通用词/颜色话题）。
  entry({ id: 'z', tags: ['配色'], topic: '前端配色', summary: '暖金与深灰配色方案' }),
];

test('分区提示：命中标签时返回对应标签 pool（仅作提示）', () => {
  const part = partitionByTags(ENTRIES, ['发布'], 2);
  assert.ok(part);
  assert.deepEqual(part.entries.map(e => e.id).sort(), ['a', 'e']);
  assert.ok(part.tags.includes('发布方式'));
});

test('分区提示：命中不到返回 null（交给全库兜底）', () => {
  assert.equal(partitionByTags(ENTRIES, ['今天天气'], 2), null);
});

test('分区提示：分区太小也返回 null', () => {
  assert.equal(partitionByTags(ENTRIES, ['记忆插件'], 3), null);
});

test('B3：分区命中时 results 仍来自全库——分区外相关摘要条目必须入选且排在前面', () => {
  const query = { tokens: tokenize('发布 召回 机制'), text: '发布 召回 机制' };
  const { partitions, results } = recallWithPartitions(ENTRIES, query, NOW, undefined, undefined, { minPartition: 2 });
  assert.ok(partitions, '「发布」命中 3 个标签（发布方式/发布流程的召回与回滚 等）应给出提示');
  assert.ok(results.length > 0);
  assert.ok(results.some(r => r.id === 'x'), '分区外仅摘要命中的相关条目必须能入选（旧实现会硬截断丢弃）');
  assert.equal(results[0].id, 'x', '分区外同时命中发布/召回/机制摘要的条目应排在最前，而不是被硬过滤');
  assert.ok(!results.some(r => r.id === 'z'), '无关配色条目不得混入');
  // 与全库 recallFromIndex 完全一致：不存在「命中分区就走另一条打分/截断路径」的旁路。
  const full = recallFromIndex(ENTRIES, query, NOW);
  assert.deepEqual(results.map(r => [r.id, r.score, r.match]), full.map(r => [r.id, r.score, r.match]));
});

test('B3：未命中足够大的分区时用全库，结果与全库入口一致', () => {
  const query = { tokens: ['对话约定'] };
  const { partitions, results } = recallWithPartitions(ENTRIES, query, NOW);
  // 对话约定只有 2 条，低于默认 minSize 3 → 不作分区提示。
  assert.equal(partitions, null);
  assert.ok(results.some(r => r.id === 'b'));
  assert.ok(results.some(r => r.id === 'c'));
  assert.deepEqual(results.map(r => r.id), recallFromIndex(ENTRIES, query, NOW).map(r => r.id));
});

test('B3：只有无标签前缀双向前缀口径——查询词以标签开头不算命中', () => {
  // 旧 partitionByTags 接受 needle.startsWith(tag)（双向前缀），与 matchTags 不一致；
  // 现在两处都只接受 标签===查询词 或 标签以查询词开头。
  const part = partitionByTags(ENTRIES, ['发布方式的补充说明'], 1);
  assert.equal(part, null, '查询词比标签长且不是前缀命中时，不应把标签拉进分区提示');
  const exactLike = partitionByTags(ENTRIES, ['对话约定'], 2);
  assert.ok(exactLike);
  assert.deepEqual(exactLike.entries.map(e => e.id).sort(), ['b', 'c']);
});
