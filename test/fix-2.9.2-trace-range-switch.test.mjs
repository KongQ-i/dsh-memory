/**
 * 2.9.2 调用追踪默认范围与切换流畅性回归：
 * - 默认显示今天（首屏请求 days=1），保留 7 天/30 天范围映射；
 * - 已有数据时切换时间范围保留 KPI、图表与列表，只在新范围响应到达后替换；
 * - 整块加载态只用于首屏或无数据重试，不会在切范围时清空 payload 造成高度跳变；
 * - 新范围加载中不加载旧范围分页，失败后才进入错误态并可重试；
 * - 新范围数据到达后趋势条仍滚到最新一轮，空态文案与当前范围一致，两份客户端逐字节一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const rootSource = readFileSync(new URL('client.js', root), 'utf8');
const libSource = readFileSync(new URL('lib/client.js', root), 'utf8');

const componentSource = (() => {
  const start = rootSource.indexOf('function MemoryTelemetry(props) {');
  const end = rootSource.indexOf('function BentoView(props) {');
  assert.ok(start > 0 && end > start, '定位 MemoryTelemetry');
  return rootSource.slice(start, end);
})();
const fetchEffect = (() => {
  const start = componentSource.indexOf('/* 首屏 / 时间范围');
  const end = componentSource.indexOf('}, [range, refreshKey, localKey, autoTick]);', start);
  assert.ok(start > 0 && end > start, '定位遥测拉取 effect');
  return componentSource.slice(start, end);
})();
const loadMoreSource = (() => {
  const start = componentSource.indexOf('const loadMore = () => {');
  const end = componentSource.indexOf('// 悬停/聚焦只换读数', start);
  assert.ok(start > 0 && end > start, '定位 loadMore');
  return componentSource.slice(start, end);
})();

test('默认显示今天，首屏按 days=1 请求，7 天与 30 天映射保持不变', () => {
  new vm.Script(rootSource, { filename: 'client.js' });
  assert.match(componentSource, /const \[range, setRange\] = useState\('today'\);/);
  assert.match(rootSource, /const TRACE_RANGE_DAYS = \{ today: 1, '7d': 7, '30d': 30 \};/);
  assert.match(fetchEffect, /const days = TRACE_RANGE_DAYS\[range\] \|\| 30;/);
  assert.match(fetchEffect, /const url = TELEMETRY_URL \+ '\?days=' \+ encodeURIComponent\(String\(days\)\) \+ '&limit=' \+ encodeURIComponent\(String\(TRACE_PAGE_SIZE\)\);/);
  assert.match(componentSource, /\}, \[range, refreshKey, localKey, autoTick\]\);/);
  assert.equal(rootSource, libSource, '根目录与 lib/client.js 必须逐字节一致');
});

test('切换时间范围不再先把 payload 清空成加载态，已有画面保留到新响应到达', () => {
  assert.match(fetchEffect, /const prev = payloadRef\.current;\s*\n\s*const soft = !!\(prev && prev\.range === range\);/);
  assert.match(fetchEffect, /if \(!soft\) \{\s*\n\s*if \(!prev\) \{\s*\n\s*commitPayload\(null\);\s*\n\s*setStatus\('loading'\);\s*\n\s*\}/);
  assert.doesNotMatch(fetchEffect, /if \(!soft\) \{\s*\n\s*commitPayload\(null\);/);
  assert.equal((componentSource.match(/setStatus\('loading'\)/g) || []).length, 1, '整个组件只有首屏/无数据入口会进入整块加载态');
  assert.ok(componentSource.indexOf("setStatus('loading')") > componentSource.indexOf('if (!prev)'), '加载态必须在 !prev 分支内');
  assert.match(componentSource, /if \(status === 'loading' && !payload\) \{/, '已有 payload 时不再渲染整块加载态');
  assert.match(fetchEffect, /if \(soft && prev\) \{[\s\S]*?\} else \{[\s\S]*?commitPayload\(\{ \.\.\.data, range, days, turns: sortTelemetryTurns\(fresh\), pages: 1 \}\);/);
  assert.match(fetchEffect, /commitPayload\(\{[\s\S]*?range, days,\s*\n\s*turns: keepPages \? mergeTelemetryTurns\(fresh, prev\.turns, range, nowMs\) : sortTelemetryTurns\(fresh\),/);
});

test('切范围期间忽略旧范围分页；失败后才清空画面并进入可重试的错误态', () => {
  assert.match(loadMoreSource, /if \(!prev \|\| prev\.range !== rangeRef\.current \|\| moreBusyRef\.current \|\| loadingMore \|\| !prev\.hasMore \|\| !prev\.nextCursor\) return;/);
  assert.equal((fetchEffect.match(/commitPayload\(null\);/g) || []).length, 3, '仅首屏/无数据、接口失败、网络失败三处清空');
  assert.equal((fetchEffect.match(/if \(soft && prev\) \{ setErrorText\(t\('trLoadFailed'\)\); return; \}/g) || []).length, 2, '同范围刷新失败保留旧数据并提示');
  assert.equal((fetchEffect.match(/setStatus\('error'\);/g) || []).length, 2);
  assert.match(fetchEffect, /if \(!data\.ok\) \{\s*\n\s*if \(soft && prev\) \{ setErrorText\(t\('trLoadFailed'\)\); return; \}\s*\n\s*commitPayload\(null\);\s*\n\s*setStatus\('error'\);/);
  assert.match(fetchEffect, /\.catch\(\(\) => \{\s*\n\s*if \(cancelled \|\| reqId !== requestRef\.current\) return;\s*\n\s*if \(soft && prev\) \{ setErrorText\(t\('trLoadFailed'\)\); return; \}\s*\n\s*commitPayload\(null\);\s*\n\s*setStatus\('error'\);/);
});

test('新数据到达后趋势条仍滚到最新一轮，空态按当前范围判断', () => {
  assert.match(componentSource, /if \(node\) node\.scrollLeft = node\.scrollWidth;/);
  assert.match(componentSource, /\}, \[range, kind, payload \? payload\.range : null, visible\.length > 0\]\);/);
  assert.match(componentSource, /const noneEver = counts\.all === 0;/);
  assert.match(componentSource, /const visible = useMemo\(\(\) => filterTelemetryTurns\(allTurns, range, kind, nowMs\), \[allTurns, range, kind, nowMs\]\);/);
});
