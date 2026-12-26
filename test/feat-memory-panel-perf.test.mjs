/**
 * 记忆面板主线程回归（本机 UI 迭代）：
 * - Bento 滚动层必须是块流 + 稳定滚动槽，避免读数/摘要变化触发整棵卡片树重排；
 * - 索引摘要只在视口附近测量，条目用 content-visibility 跳过屏外排版；
 * - 懒排版下平滑跳组按真实行高逐帧校正，且用户滚动时让出控制权；
 * - 详情折叠仍惰性挂载（由既有 fold 测试覆盖）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const source = readFileSync(new URL('client.js', root), 'utf8');
const cssStart = source.indexOf('const OBSERVATORY_CSS = String.raw`');
const cssEnd = source.indexOf('`;', cssStart);
assert.ok(cssStart > 0 && cssEnd > cssStart, '定位 Observatory CSS');
const css = source.slice(cssStart, cssEnd);

test('Bento 滚动层使用块流和稳定滚动槽，不再让子项变化重排整页', () => {
  assert.match(css, /\.dmxb-scroll \{ display: block; padding: 24px 26px 18px; --obs-flow-gap: 16px; scrollbar-gutter: stable;/);
  assert.match(css, /\.dmxb-scroll > \* \+ \* \{ margin-top: var\(--obs-flow-gap, 16px\); \}/);
  assert.match(css, /\.dmxb-scroll \{ padding: 18px 16px 14px; --obs-flow-gap: 14px; \}/);
  assert.match(css, /\.dmxb-scroll \{ padding: 14px 12px 12px; --obs-flow-gap: 12px; \}/);
  assert.doesNotMatch(css, /\.dmxb-scroll \{[^}]*display:\s*flex/, '滚动层在覆盖层里不能回到 flex column');
});

test('索引条目跳过屏外排版，摘要只在视口附近测量', () => {
  assert.match(css, /\.dmxe-entry \{[^}]*content-visibility: auto; contain-intrinsic-size: auto 146px;/);
  assert.match(css, /\.dmxe-entry--tl \{[^}]*contain-intrinsic-size: auto 143px;/);

  const summaryStart = source.indexOf('function MemorySummary({ text }) {');
  const summaryEnd = source.indexOf('/**\n     * 记忆索引的次级页面', summaryStart);
  assert.ok(summaryStart > 0 && summaryEnd > summaryStart, '定位 MemorySummary');
  const component = source.slice(summaryStart, summaryEnd);
  assert.match(component, /new IntersectionObserver\(entries => \{/);
  assert.match(component, /rootMargin: '240px 0px'/);
  assert.match(component, /if \(intersect\) intersect\.disconnect\(\);/);
  assert.match(component, /const start = \(\) => \{\s*\n\s*measure\(\);/);
  const startPos = component.indexOf('const start = () => {');
  const firstMeasure = component.indexOf('measure();');
  const observerPos = component.indexOf('new IntersectionObserver');
  assert.ok(startPos < firstMeasure && firstMeasure < observerPos, '首次 measure 只能在 IntersectionObserver 命中或回退后的 start 中调用');
  assert.match(component, /else start\(\);/);
  assert.match(component, /if \(resizeObserver\) resizeObserver\.disconnect\(\);/);
});

test('懒排版下的索引导航仍能精确落到目标分组', () => {
  const start = source.indexOf('const jumpTo = key => {');
  const end = source.indexOf('const onPaneScroll = () => {', start);
  assert.ok(start > 0 && end > start, '定位 jumpTo');
  const jump = source.slice(start, end);
  assert.match(jump, /const targetTop = \(\) => \{/);
  assert.match(jump, /const goal = targetTop\(\);/);
  assert.match(jump, /currentPane\.scrollTop \+= diff \* factor;/);
  assert.match(jump, /if \(stable >= 3\) \{ jumpRaf\.current = 0; return; \}/);
  assert.match(source, /pane\.addEventListener\('wheel', stop, \{ passive: true \}\);/);
  assert.match(source, /pane\.addEventListener\('pointerdown', stop, \{ passive: true \}\);/);
  assert.match(source, /const jumpRaf = useRef\(0\);/);
});
