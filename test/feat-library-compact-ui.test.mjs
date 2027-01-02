/**
 * 记忆库精简总览回归（本机 UI 迭代）：
 * - 总览改用 DSH 上下文洞察式的中性画布、1px 细线、12px 圆角与紧凑网格；
 * - KPI、7 天新增、近 14 周热力日历、容量、置顶、强度、标签、存储、索引入口仍在；
 * - 总览只覆盖 Bento 皮肤与网格，不改搜索、钻取、待确认、设置、追踪和星图行为；
 * - 日历不再是 365 格的全年大卡，新文案在中英词典与语言包里一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const rootSource = readFileSync(new URL('client.js', root), 'utf8');
const libSource = readFileSync(new URL('lib/client.js', root), 'utf8');
const zh = JSON.parse(readFileSync(new URL('locale/zh.json', root), 'utf8')).ui;
const en = JSON.parse(readFileSync(new URL('locale/en.json', root), 'utf8')).ui;

test('两份前端产物逐字节一致，精简样式挂在总览与夜穹节点上', () => {
  assert.equal(rootSource, libSource);
  assert.match(rootSource, /const LIBRARY_CSS = String\.raw`/);
  assert.match(rootSource, /\/\* <library-compact-ui>/);
  const mounts = rootSource.match(/h\('style', \{ key: 'librarycss' \}, LIBRARY_CSS\)/g) || [];
  assert.equal(mounts.length, 2, 'librarycss 需挂在 BentoView 与常驻的 nebulaNode 上，保证样式顺序在 Observatory 之后');
  const start = rootSource.indexOf('const LIBRARY_CSS = String.raw`');
  const end = rootSource.indexOf('`;', start);
  const css = rootSource.slice(start, end);
  assert.doesNotMatch(css, /linear-gradient|radial-gradient/, '总览不再用渐变主视觉');
  assert.doesNotMatch(css, /backdrop-filter/, '总览不再叠玻璃模糊');
  assert.match(css, /\.dmxb\[data-theme="paper"\] \{[\s\S]*?--paper: #f5f6f8;[\s\S]*?--card: #ffffff;/);
  assert.match(css, /\.dmxb-stats \{[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.dmxb-card--total \{ grid-column: span 5; \}/);
  assert.match(css, /\.dmxb-card--week \{ grid-column: span 4; \}/);
  assert.match(css, /\.dmxb-card--cat \{[\s\S]*?grid-column: span 4;/);
  assert.match(css, /\.dmxb-cal-grid \{ display: grid; grid-template-columns: repeat\(14, 14px\);/);
  assert.match(css, /@container \(max-width: 900px\) \{[\s\S]*?\.dmxb-stats \{ grid-column: span 12;/);
  assert.match(css, /@container \(max-width: 760px\) \{[\s\S]*?\.dmxb-searchwrap \{ order: 5; flex: 1 0 100%;/);
  assert.match(css, /@container \(max-width: 640px\) \{[\s\S]*?grid-column: span 12;/);
});

test('总览仍保留全部功能入口，只移除旧封面色块', () => {
  const start = rootSource.indexOf('function BentoView(props) {');
  const end = rootSource.indexOf('/* <sky-section:start>', start);
  const view = rootSource.slice(start, end);
  assert.ok(start > 0 && end > start);
  for (const marker of [
    "h('div', { key: 'stats', className: 'dmxb-stats'",
    "stat('total', t('bentoAll'), String(rows)",
    "stat('pin', t('bentoPinned'), String(pinned)",
    "stat('week', t('bentoWeek'), `+${weekTotal}`",
    "stat('strength', t('bentoStrength'), String(avgRep)",
    "card('week', 'dmxb-card--sun dmxb-card--week'",
    "card('cal', 'dmxb-card--cal'",
    "h(MemoryCalendarCard, { key: 'cal', entries })",
    "card('total', 'dmxb-card--total'",
    "card('pin', 'dmxb-card--pin'",
    "card('strength', 'dmxb-card--strength'",
    "card('tags', 'dmxb-card--tags'",
    "card('root', 'dmxb-card--root'",
    "card('cat', 'dmxb-card--full dmxb-card--cat'",
    "h(MemoryTelemetry, { key: 'trace', refreshKey: telemetryTick })",
    "h('div', { key: 'foot', className: 'dmxb-foot' }"
  ]) assert.ok(view.includes(marker), marker);
  const order = ['stats', "card('week'", "card('cal'", "card('total'", "card('pin'", "card('strength'", "card('tags'", "card('root'", "card('cat'", "card('inbox'", 'MemoryTelemetry', "key: 'foot'"];
  let last = -1;
  for (const marker of order) {
    const at = view.indexOf(marker);
    assert.ok(at > last, marker + ' 顺序');
    last = at;
  }
  // 交互入口与行为仍在：搜索下拉、钻取、索引、待确认、设置、按钮 aria。
  for (const marker of ['role: \'combobox\'', 'setDrill(\'total\')', "setBrowseMode('group')", 'onResolveInbox', 'onOpenSettings', 'onSwitch']) {
    assert.ok(view.includes(marker), marker);
  }
});

test('2.10.1 恢复磁吸点阵背景：BentoView 两处挂载 MagnetField 且精简层不隐藏点阵', () => {
  const start = rootSource.indexOf('function BentoView(props) {');
  const end = rootSource.indexOf('/* <sky-section:start>', start);
  const view = rootSource.slice(start, end);
  assert.ok(start > 0 && end > start);
  const mounts = view.match(/h\(MagnetField, \{ key: 'dots', theme \}\)/g) || [];
  assert.equal(mounts.length, 2, '冷启动与正常渲染各挂一处，与 2.9.2 一致');
  const bootAt = view.indexOf("h('div', { key: 'boot', className: 'dmxb-boot'");
  const firstDots = view.indexOf("h(MagnetField, { key: 'dots', theme })");
  assert.ok(firstDots > 0 && firstDots < bootAt, '冷启动分支需在加载态之前挂点阵');
  const styleAt = view.indexOf("h('style', { key: 'librarycss' }, LIBRARY_CSS)");
  const secondDots = view.indexOf("h(MagnetField, { key: 'dots', theme })", styleAt);
  const scrollAt = view.indexOf("h('div', { key: 'scroll', className: 'dmxb-scroll' }", styleAt);
  assert.ok(styleAt > 0 && secondDots > styleAt && secondDots < scrollAt, '正常渲染需在精简样式之后、滚动层之前挂点阵');
  const cssStart = rootSource.indexOf('const LIBRARY_CSS = String.raw`');
  const cssEnd = rootSource.indexOf('`;', cssStart);
  const css = rootSource.slice(cssStart, cssEnd);
  assert.doesNotMatch(css, /\.dmxb-dots\s*\{[^}]*display:\s*none/, '精简层不得隐藏磁吸点阵');
  assert.ok(rootSource.includes('function MagnetField({ theme })'), 'MagnetField 实现仍需保留');
});

test('记忆日历改为近 14 周热力格，保留月份键与摘要口径', () => {
  const start = rootSource.indexOf('function MemoryCalendar(props) {');
  const end = rootSource.indexOf('const MemoryCalendarCard = React.memo(MemoryCalendar);', start);
  const component = rootSource.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.match(component, /const WEEKS = 14;/);
  assert.match(component, /const weekStart = new Date\(year, now\.getMonth\(\), now\.getDate\(\) - todayDow - \(WEEKS - 1\) \* 7\);/);
  assert.match(component, /gridColumn: col \+ 1, gridRow: row \+ 1/);
  assert.match(component, /recentWeeks: weeks, recentTotal, recentActive, recentPeak/);
  assert.match(component, /if \(!future && day\.getDate\(\) === 1\) labelMonth = day\.getMonth\(\);/);
  assert.doesNotMatch(component, /UmDotField|dmxb-cal-rip|dmxb-cal-hot/, '日历不再挂装饰动画与跟随指针高亮层');
  assert.match(rootSource, /const key = \(d\.getMonth\(\) \+ 1\) \* 100 \+ d\.getDate\(\);/);
  assert.match(rootSource, /today: \(now\.getMonth\(\) \+ 1\) \* 100 \+ now\.getDate\(\)/);
  assert.match(rootSource, /earliest === null \? \(now\.getMonth\(\) \+ 1\) \* 100 \+ now\.getDate\(\) : earliest/);
});

test('日历摘要文案同步内置词典与语言包', () => {
  assert.equal(zh.calSummary, '记忆日历：近 14 周 {active} 天有记录，共 {total} 条记忆');
  assert.equal(en.calSummary, 'Memory calendar: {active} active days in the last 14 weeks, {total} memories');
  assert.ok(rootSource.includes("calSummary: '记忆日历：近 14 周 {active} 天有记录，共 {total} 条记忆'"));
  assert.ok(rootSource.includes("calSummary: 'Memory calendar: {active} active days in the last 14 weeks, {total} memories'"));
});
