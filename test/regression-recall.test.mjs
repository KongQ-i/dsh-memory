/**
 * 回归测试：召回打分契约（从 0.7.1 迁移）。
 *
 * 召回是这个插件的核心价值，0.7.2 的随包测试没有直接覆盖打分规则。
 * 这里锁定三件事：标签 exact 优先于 prefix、纯摘要命中必须标记为 summary、
 * 以及衰减强度低于门槛时摘要通道整段归零。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { countSummaryWordHits, matchTags, recallFromIndex } from '../dist/index.js';

const FRESH = '2026-11-20T09:00:00.000Z';
/** FRESH 之后 200 小时：R≈0.66，低于 0.8 的摘要门槛。 */
const STALE = '2026-11-28T17:00:00.000Z';

function entry(overrides = {}) {
  return {
    id: 'm-1', file: 'facts.md', zone: 'hot', tags: ['发布', '部署', '灰度'],
    lastReinforcedAt: FRESH, rep: 0, confidence: '高', pin: false,
    fadeCandidateAt: null, fadedAt: null, createdAt: FRESH,
    topic: '发布方式', summary: '每周三灰度发布', ...overrides,
  };
}

test('回归·标签匹配 exact 优先于 prefix，大小写不敏感', () => {
  assert.equal(matchTags(['发布', '部署'], ['发布']), 'exact');
  assert.equal(matchTags(['发布', '部署'], ['部']), 'prefix');
  assert.equal(matchTags(['Deploy'], ['deploy']), 'exact');
  assert.equal(matchTags(['发布'], ['部署']), null);
  assert.equal(matchTags(['发布'], []), null);
});

test('回归·摘要命中按不同查询词计数', () => {
  assert.equal(countSummaryWordHits('每周三灰度发布', ['每周', '灰度', '发布']), 3);
  assert.equal(countSummaryWordHits('每周三灰度发布', ['发布', '发布', '每周']), 2);
  assert.equal(countSummaryWordHits('每周三灰度发布', ['无关']), 0);
});

test('回归·标签命中进入候选并区分 exact 与 prefix', () => {
  const exact = recallFromIndex([entry()], { tokens: ['发布'] }, FRESH);
  assert.equal(exact.length, 1);
  assert.equal(exact[0]?.match, 'exact');

  const prefix = recallFromIndex([entry()], { tokens: ['灰'] }, FRESH);
  assert.equal(prefix[0]?.match, 'prefix');
});

test('回归·纯摘要命中标记为 summary，不伪装成 exact', () => {
  const item = entry({ id: 'm-9', tags: ['运维'], summary: '每周三灰度发布' });
  const results = recallFromIndex([item], { tokens: ['每周', '灰度', '发布'] }, FRESH);
  assert.equal(results.length, 1);
  assert.equal(results[0]?.match, 'summary');
});

test('回归·衰减低于摘要门槛后，纯摘要命中整段归零', () => {
  const item = entry({ id: 'm-9', tags: ['运维'], summary: '每周三灰度发布' });
  assert.deepEqual(recallFromIndex([item], { tokens: ['每周', '灰度', '发布'] }, STALE), []);
});

test('回归·无命中与空查询都返回空结果', () => {
  assert.deepEqual(recallFromIndex([entry()], { tokens: ['完全无关'] }, FRESH), []);
  assert.deepEqual(recallFromIndex([entry()], { tokens: [] }, FRESH), []);
});

test('回归·结果按分数降序，同分按 id 升序', () => {
  const strong = entry({ id: 'b', tags: ['发布'], summary: '发布流程' });
  const weak = entry({ id: 'a', tags: ['发布'], summary: '发布流程' });
  const results = recallFromIndex([strong, weak], { tokens: ['发布'] }, FRESH);
  assert.deepEqual(results.map(item => item.id), ['a', 'b']);
});