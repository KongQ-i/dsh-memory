/**
 * Observatory UI 优化层回归：
 * - Observatory 视觉层注入到星图、仪表盘、浮层与错误态，五主题都有封面入口 token；
 * - 控件保持原生语义：Accordion 方向键、checkbox 开关、range 透明度；
 * - 性能改动可被验证：星图静止节流、Telemetry 派生缓存/折叠懒渲染、Bento 与 Explorer 预解析时间。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const rootSource = readFileSync(new URL('client.js', root), 'utf8');
const libSource = readFileSync(new URL('lib/client.js', root), 'utf8');

test('统一视觉层：五主题与组件挂载完整，两份客户端逐字节一致', () => {
  new vm.Script(rootSource, { filename: 'client.js' });
  assert.equal(rootSource, libSource);
  assert.match(rootSource, /const OBSERVATORY_CSS = String\.raw`/);
  assert.match(rootSource, /\/\* <observatory-ui>/);
  assert.match(rootSource, /--obs-hero-bg: linear-gradient/);
  for (const theme of ['linear', 'vercel', 'raycast', 'sentry']) {
    assert.ok(rootSource.includes(`.dmxb[data-theme="${theme}"] {`), `主题 ${theme} 的入口 token`);
  }
  const mounts = rootSource.match(/h\('style', \{ key: 'observatorycss' \}, OBSERVATORY_CSS\)/g) || [];
  assert.ok(mounts.length >= 6, `统一层应挂载到星图、Bento、错误/空态与 nebulaNode（实际 ${mounts.length} 处）`);
  for (const cls of ['dmxb-card--total', 'dmxb-card--pin', 'dmxb-card--week', 'dmxb-card--tags', 'dmxb-card--root', 'dmxb-card--strength']) {
    assert.ok(rootSource.includes(`'${cls}`) || rootSource.includes(` ${cls}`), cls);
  }
  const cssStart = rootSource.indexOf('const OBSERVATORY_CSS = String.raw`');
  const cssEnd = rootSource.indexOf('`;', cssStart);
  const css = rootSource.slice(cssStart, cssEnd);
  assert.doesNotMatch(css, /backdrop-filter:\s*blur/, '统一层不再给卡片叠 backdrop blur');
  assert.match(css, /font-size: 14px;/, '正文基准字号抬到 14px');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /Atomic \/ UI Moments/);
});

test('组件语义：Accordion 方向键、透明度 range 进度、Memo 日历均保留原行为', () => {
  const accStart = rootSource.indexOf('const Accordion = props => {');
  const accEnd = rootSource.indexOf('const CAP_SLIDER_COMMIT_MS', accStart);
  const acc = rootSource.slice(accStart, accEnd);
  for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) assert.ok(acc.includes(key), 'Accordion 支持 ' + key);
  assert.match(acc, /heads\[next\]\.focus\(\)/);
  assert.match(acc, /inert: ''/, '收起时仍 inert');
  assert.equal((rootSource.match(/'--obs-fill': Math\.round\(/g) || []).length, 2, '两个设置入口的透明度 range 都带进度变量');
  assert.match(rootSource, /const MemoryCalendarCard = React\.memo\(MemoryCalendar\);/);
  assert.match(rootSource, /h\(MemoryCalendarCard, \{ key: 'cal', entries \}\)/);
  assert.match(rootSource, /Stretch Toggle/);
  assert.match(rootSource, /Bottom Sheet/);
  assert.match(rootSource, /Satisfaction/);
});

test('主线程：Telemetry 派生缓存、折叠懒渲染与时间标签缓存', () => {
  const start = rootSource.indexOf('function MemoryTelemetry(props) {');
  const end = rootSource.indexOf('function BentoView(props) {');
  assert.ok(start > 0 && end > start);
  const component = rootSource.slice(start, end);
  assert.match(component, /const nowMs = useMemo\(\(\) => Date\.now\(\), \[payload, range, kind, refreshKey, localKey, autoTick\]\);/);
  assert.match(component, /const allTurns = useMemo\(\(\) => sortTelemetryTurns\(payload \? payload\.turns : \[\]\), \[payload\]\);/);
  assert.match(component, /const visible = useMemo\(\(\) => filterTelemetryTurns\(allTurns, range, kind, nowMs\), \[allTurns, range, kind, nowMs\]\);/);
  assert.match(component, /const labelCache = useMemo\(\(\) => new Map\(\), \[nowMs\]\);/);
  assert.match(component, /const timeLabelOf = turn => \{/);
  assert.equal((component.match(/traceTimeLabel\(/g) || []).length, 1, 'traceTimeLabel 只留在缓存读取的未命中分支');
  assert.ok((component.match(/timeLabelOf\(/g) || []).length >= 5, '图表读数和列表都走缓存标签');
  assert.match(component, /\}, open \? \(turn\.calls\.length === 0/);
  assert.match(component, /open \? \(turn\.calls\.length === 0[\s\S]{0,2200}?\) : null\)/, '收起轮次不挂载 calls');
});

test('渲染路径：Bento 排序、Explorer 排序提前解析时间且只比较数值', () => {
  assert.match(rootSource, /rows\.push\(\{ entry, at: Date\.parse\(entry\.lastReinforcedAt \|\| entry\.createdAt \|\| ''\) \|\| 0 \}\);/);
  assert.match(rootSource, /rows\.sort\(\(a, b\) => b\.at - a\.at\);/);
  assert.match(rootSource, /list\.push\(\{ entry, ms: memoryMs\(entry, sort\), topic: String\(entry\.topic\), id: String\(entry\.id\) \}\);/);
  assert.match(rootSource, /const av = a\.ms;\s*\n\s*const bv = b\.ms;/);
  assert.match(rootSource, /const currentYear = new Date\(\)\.getFullYear\(\);\s*\n\s*let calTotal = 0;/);
  assert.doesNotMatch(rootSource, /const calTotal = entries\.filter\(entry => \{/, 'calTotal 已并入聚合缓存');
});

test('夜穹：静止时降帧、减弱动态仅按需重绘，交互与复位接口不变', () => {
  const start = rootSource.indexOf('/* <sky-engine>');
  const end = rootSource.indexOf('/* </sky-engine> */', start);
  const engine = rootSource.slice(start, end);
  assert.match(engine, /let datasetEpoch = 0, lastSig = '', lastPaint = 0;/);
  assert.match(engine, /const changed = sig !== lastSig;/);
  assert.match(engine, /if \(reduceMotion\) \{\s*\n\s*if \(!changed\) return;/);
  assert.match(engine, /if \(!moving && now - lastPaint < 66\) return;/);
  assert.match(engine, /datasetEpoch \+= 1;/);
  assert.match(engine, /if \(tipFor !== hover\) \{ tipW = hoverTip\.offsetWidth \|\| 140; tipFor = hover; \}/);
  assert.match(engine, /function resetView\(focusCanvas\)/);
  assert.match(engine, /function setPaused\(value\)/);
  assert.match(engine, /lastSig = '';/);
});
