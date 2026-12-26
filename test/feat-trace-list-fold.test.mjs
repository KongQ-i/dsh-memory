/**
 * 调用追踪「最近对话」栏的折叠回归：
 * - 标题行是原生 button，带 aria-expanded / aria-controls，默认展开；
 * - 折叠时列表与「加载更多」一起 inert，轮次数量仍显示在标题行；
 * - 展开/收起用 grid 行高过渡，焦点可见，尊重全局减弱动态规则；
 * - 根 client.js 与 lib/client.js 保持逐字节一致。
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
const traceCss = (() => {
  const start = rootSource.indexOf('/* ═══ 调用追踪（2.6.0）');
  const end = rootSource.indexOf('@media (prefers-reduced-motion: reduce)', start);
  assert.ok(start > 0 && end > start, '定位调用追踪样式');
  return rootSource.slice(start, end);
})();

test('产物：语法可解析，根目录与 lib/client.js 逐字节一致', () => {
  new vm.Script(rootSource, { filename: 'client.js' });
  assert.equal(rootSource, libSource);
});

test('最近对话默认展开，标题行是带 aria-expanded/aria-controls 的折叠按钮', () => {
  assert.match(componentSource, /const \[listOpen, setListOpen\] = useState\(true\);/);
  assert.match(componentSource, /const listBodyId = uid \+ '-list';/);
  assert.match(componentSource, /className: 'dmxb-tr-listwrap' \+ \(listOpen \? '' : ' is-closed'\)/);
  assert.match(componentSource, /className: 'dmxb-tr-ltoggle',\s*'aria-expanded': listOpen \? 'true' : 'false',\s*'aria-controls': listBodyId,\s*onClick: \(\) => setListOpen\(open => !open\)/);
  assert.match(componentSource, /h\('span', \{ key: 't', className: 'dmxb-tr-ltitle' \}, t\('trListTitle'\)\)/);
  assert.match(componentSource, /className: 'dmxb-tr-lcount' \}, t\('trListCount'\)\.replace\('\{n\}', String\(visible\.length\)\)\)/);
  assert.match(componentSource, /className: 'dmxb-tr-lchev', 'aria-hidden': true/);
  // 标题、数量、箭头都在按钮里；列表和「加载更多」在按钮之外的折叠体里。
  assert.ok(componentSource.indexOf("className: 'dmxb-tr-ltoggle'") < componentSource.indexOf("className: 'dmxb-tr-lbody'"));
  assert.ok(componentSource.indexOf("className: 'dmxb-tr-lbody'") < componentSource.indexOf("className: 'dmxb-tr-items'"));
  assert.ok(componentSource.indexOf("className: 'dmxb-tr-items'") < componentSource.indexOf("className: 'dmxb-btn dmxb-tr-morebtn'"));
});

test('折叠体：id 受控、收起时 inert，轮次与加载更多一起隐藏但保留 DOM', () => {
  assert.match(componentSource, /key: 'body', id: listBodyId, className: 'dmxb-tr-lbody',\s*\.\.\.\(listOpen \? \{\} : \{ inert: '' \}\)/);
  assert.match(componentSource, /h\('div', \{ key: 'inner', className: 'dmxb-tr-linner' \}, \[/);
  assert.match(componentSource, /payload\.hasMore && payload\.nextCursor\s*\? h\('div', \{ key: 'more', className: 'dmxb-tr-more' \}/);
});

test('样式：箭头随展开态旋转、grid 0fr 收起、焦点可见且只作用于标题按钮', () => {
  assert.match(traceCss, /\.dmxb-tr-ltoggle \{[\s\S]*?min-height: 36px;[\s\S]*?font: inherit;[\s\S]*?cursor: pointer;/);
  assert.match(traceCss, /\.dmxb-tr-ltoggle:hover \{ background: color-mix\(in srgb, var\(--ink\) 4\.5%, transparent\); \}/);
  assert.match(traceCss, /\.dmxb-tr-ltoggle:focus-visible \{ outline: 2px solid var\(--ink\); outline-offset: -2px; \}/);
  assert.match(traceCss, /\.dmxb-tr-lchev \{[\s\S]*?transform: rotate\(90deg\);/);
  assert.match(traceCss, /\.dmxb-tr-ltoggle\[aria-expanded="false"\] \.dmxb-tr-lchev \{ transform: rotate\(0deg\); \}/);
  assert.match(traceCss, /\.dmxb-tr-lbody \{[\s\S]*?display: grid; grid-template-rows: 1fr; margin-top: 8px;/);
  assert.match(traceCss, /\.dmxb-tr-listwrap\.is-closed \.dmxb-tr-lbody \{ grid-template-rows: 0fr; margin-top: 0; \}/);
  assert.match(traceCss, /\.dmxb-tr-linner \{ min-height: 0; overflow: hidden; display: flex; flex-direction: column; gap: 8px; min-width: 0; \}/);
});
