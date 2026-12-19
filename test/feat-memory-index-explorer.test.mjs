/**
 * 记忆索引入口与次级页回归（2.3.0）：
 * 仪表盘新栏目必须可打开；次级页同时提供分组 / 时间两种看法、四个排序、
 * 全文展开、双语文案与随面板宽度收拢的布局，且根目录与 lib 两份客户端一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const rootSource = readFileSync(new URL('client.js', root), 'utf8');
const libSource = readFileSync(new URL('lib/client.js', root), 'utf8');
const zh = JSON.parse(readFileSync(new URL('locale/zh.json', root), 'utf8')).ui;
const en = JSON.parse(readFileSync(new URL('locale/en.json', root), 'utf8')).ui;

test('两份前端产物逐字节一致，并包含索引入口与独立次级页', () => {
  assert.equal(rootSource, libSource);
  assert.match(rootSource, /function MemoryExplorer\(props\)/);
  assert.match(rootSource, /function MemorySummary\(\{ text \}\)/);
  assert.match(rootSource, /card\('cat', 'dmxb-card--full dmxb-card--cat'/);
  assert.match(rootSource, /const explorerPanel = browseMode === '' \? null : h\(MemoryExplorer/);
});

test('分组与时间视图、四种排序全部可切换', () => {
  assert.match(rootSource, /tab\('group', t\('idxGroup'\), 0\)/);
  assert.match(rootSource, /tab\('time', t\('idxTimeline'\), 1\)/);
  assert.match(rootSource, /const groupOptions = \[\['category', t\('idxByCategory'\)\], \['status', t\('idxByState'\)\]\]/);
  assert.match(rootSource, /const sortOptions = \[\['newest', t\('idxNewest'\)\], \['oldest', t\('idxOldest'\)\], \['recent', t\('idxRecent'\)\], \['stale', t\('idxStale'\)\]\]/);
  assert.match(rootSource, /entry\.pin === true \? 'pinned'/);
  assert.match(rootSource, /mode === 'recent' \|\| mode === 'stale'/);
  // 排序状态在切视图 / 切分组时不会被重置成默认值。
  assert.match(rootSource, /const \[sort, setSort\] = useState\('newest'\)/);
  assert.match(rootSource, /\}, \[view, groupBy, sort, needle\]\);/);
});

test('长摘要默认两行，仅在确实被裁切时提供展开与收起', () => {
  assert.match(rootSource, /-webkit-line-clamp: 2/);
  assert.match(rootSource, /node\.scrollHeight > node\.clientHeight \+ 1/);
  assert.match(rootSource, /expanded \? t\('idxCollapse'\) : t\('idxExpand'\)/);
  assert.match(rootSource, /'aria-expanded': expanded \? 'true' : 'false'/);
});

test('窄面板下面板与索引签收拢，焦点与动效约束仍在', () => {
  assert.match(rootSource, /@container \(max-width: 760px\) \{\s*\.dmxb-catbtn \{ grid-template-columns: auto minmax\(0, 1fr\) auto;/);
  assert.match(rootSource, /@container \(max-width: 720px\) \{\s*\.dmxe-main \{ grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(rootSource, /@container \(max-width: 440px\) \{\s*\.dmxb-cat-peek \{ grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(rootSource, /role: 'tablist'/);
  assert.match(rootSource, /role: 'tabpanel'/);
  assert.match(rootSource, /if \(event\.key === 'Escape' && native && \(native\.isComposing \|\| native\.keyCode === 229\)\)/);
});

test('新增文案同时覆盖内置词典与两个语言包', () => {
  const keys = ['idxGroup', 'idxTimeline', 'idxViews', 'idxGroupBy', 'idxByCategory', 'idxByState',
    'idxSort', 'idxNewest', 'idxOldest', 'idxRecent', 'idxStale', 'idxFound', 'idxUnknownDate',
    'idxExpand', 'idxCollapse'];
  for (const key of keys) {
    assert.equal(typeof zh[key], 'string', 'zh.' + key);
    assert.equal(typeof en[key], 'string', 'en.' + key);
    assert.ok(zh[key].length > 0 && en[key].length > 0, key + ' 非空');
    const dictReads = [...rootSource.matchAll(new RegExp("\\b" + key + ":\\s*'[^']+'", 'g'))];
    assert.equal(dictReads.length, 2, key + ' 在内置 zh/en 词典各出现一次');
  }
  assert.equal(zh.idxFound, '找到 {n} 条 / 共 {total} 条');
  assert.equal(en.idxFound, '{n} of {total}');
  const used = new Set([...rootSource.matchAll(/\bt\('([A-Za-z][A-Za-z0-9]*)'\)/g)].map(match => match[1]));
  for (const key of used) {
    assert.equal(typeof zh[key], 'string', 'zh 覆盖 ' + key);
    assert.equal(typeof en[key], 'string', 'en 覆盖 ' + key);
  }
});

test('Atomic 优化：下划线标签、多开折叠分组、渐隐展开全文', () => {
  // Underline Tabs：测真实布局盒，拉伸—回弹动画由 CSS 变量驱动，减弱动态时直接落位。
  assert.match(rootSource, /Atomic · Underline Tabs/);
  assert.match(rootSource, /className: 'dmxe-tab'/);
  assert.match(rootSource, /className: 'dmxe-ink'/);
  assert.match(rootSource, /@keyframes dmxe-ink-sweep/);
  assert.match(rootSource, /const wideW = to\.width \* 1\.16;/);
  assert.match(rootSource, /const from = \{ left: parseFloat\(computed\.left\) \|\| ink\.offsetLeft, width: parseFloat\(computed\.width\) \|\| ink\.offsetWidth \};/);
  assert.match(rootSource, /matchMedia\('\(prefers-reduced-motion: reduce\)'\)\.matches/);
  // Accordion：默认全开、可多开；折叠态 aria-expanded=false + aria-hidden + inert，grid rows 0fr 收起。
  assert.match(rootSource, /Atomic · Accordion/);
  assert.match(rootSource, /const \[collapsed, setCollapsed\] = useState\(\{ sig: '', keys: \{\} \}\);/);
  assert.match(rootSource, /'aria-expanded': closed \? 'false' : 'true', 'aria-controls': panelId/);
  assert.match(rootSource, /'aria-hidden': closed \? 'true' : undefined, inert: closed \? '' : undefined/);
  assert.match(rootSource, /\.dmxe-gpanel\[aria-hidden="true"\] \{ grid-template-rows: 0fr; \}/);
  assert.match(rootSource, /const collapsedKeys = collapsed\.sig === collapseSig \? collapsed\.keys : \{\};/);
  // 跳转到收起的组前先展开，等布局提交后再量落点。
  assert.match(rootSource, /const wasCollapsed = !!collapsedKeys\[key\];/);
  assert.match(rootSource, /raf\(\(\) => raf\(reveal\)\);/);
  // Show More：真正裁切才出现渐隐与按钮，渐隐淡出、箭头翻面。
  assert.match(rootSource, /Atomic · Show More/);
  assert.match(rootSource, /className: 'dmxe-sumfade' \+ \(expanded \? ' is-off' : ''\)/);
  assert.match(rootSource, /className: 'dmxe-more-chev'/);
  assert.match(rootSource, /\.dmxe-more\[aria-expanded="true"\] \.dmxe-more-chev \{ transform: rotate\(180deg\); \}/);
});
