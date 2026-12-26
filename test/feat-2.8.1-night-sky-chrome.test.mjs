/**
 * 2.8.1 夜穹星图界面收口：
 * - 去掉左上 HUD、底部仪器坞（减星/星座线/复位）与操作提示；
 * - 右上工具栏按「复位、刷新、设置、仪表盘」排列，星图不再提供待确认入口；
 * - 工具栏采用 Atomic · Copy Button 改写的胶囊按钮，含回弹按压、窄屏与减弱动态；
 * - 只改界面，星图数据与复位能力仍走原引擎。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const lib = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
const start = root.indexOf('/* <sky-section:start>');
const end = root.indexOf('/* <sky-section:end> */');
assert.ok(start > 0 && end > start, 'client.js 中应存在夜穹星图区块');
const section = root.slice(start, end);
const viewStart = section.indexOf('function SkyView');
assert.ok(viewStart > 0, '夜穹区块中应存在 SkyView');
const view = section.slice(viewStart);
const actionsStart = view.indexOf('const actions = [];');
const actionsEnd = view.indexOf("const dateLabel = card && card.createdAt", actionsStart);
const actions = view.slice(actionsStart, actionsEnd);
assert.ok(actionsStart > 0 && actionsEnd > actionsStart, '应能定位 SkyView 的工具栏定义');
const cssStart = section.indexOf('const SKY_ACTION_CSS = String.raw`');
const cssEnd = section.indexOf('`;', cssStart);
assert.ok(cssStart > 0 && cssEnd > cssStart, '应存在星图工具栏原子样式块');
const actionCss = section.slice(cssStart, cssEnd);

test('工具栏只保留复位、刷新、设置、仪表盘，顺序稳定', () => {
  const keys = ["key: 'reset'", "key: 'refresh'", "key: 'settings'", "key: 'dashboard'"];
  const positions = keys.map(key => actions.indexOf(key));
  assert.ok(positions.every(index => index >= 0), '四个动作都应存在');
  assert.deepEqual(positions.slice().sort((a, b) => a - b), positions, '复位应在原待确认位置排第一');
  assert.equal(actions.includes("key: 'inbox'"), false, '星图工具栏不得再渲染待确认按钮');
  assert.equal(actions.includes('sky-action--count'), false, '待确认计数样式不应再进入星图工具栏');
  assert.match(actions, /key: 'reset'[\s\S]{0,700}name: 'reset'/);
  assert.match(actions, /key: 'reset'[\s\S]{0,900}engine\.resetView\(false\)/, '复位继续调用原相机引擎');
});

test('HUD、底部仪器坞与提示不再进入 SkyView 渲染树', () => {
  for (const removed of [
    "className: 'sky-hud'", "className: 'sky-titleline'", "className: 'sky-countline'",
    "className: 'sky-dock'", "className: 'sky-range'", "className: 'sky-ghost'",
    "className: 'sky-hint'", 'dockNode',
  ]) {
    assert.equal(view.includes(removed), false, `SkyView 不应再渲染 ${removed}`);
  }
  assert.equal(view.includes("h('header', { className: 'sky-hud'"), false);
  assert.equal(view.includes('aria-label: text.titleLabel'), false);
});

test('Atomic 胶囊按钮样式完整、只作用于星图工具栏且尊重减弱动态', () => {
  assert.match(section, /Atomic · Copy Button/, '应保留 Atomic 出处');
  assert.match(section, /copy-morph\.html/, '应指向改写的控组件');
  assert.match(actionCss, /--action-spring: cubic-bezier\(\.3, 1\.45, \.5, 1\)/);
  assert.match(actionCss, /\.sky-root \.sky-actions \.sky-action \{/);
  assert.match(actionCss, /border-radius: 22px/);
  assert.match(actionCss, /height: 44px/);
  assert.match(actionCss, /scale: \.95/);
  assert.match(actionCss, /transition-duration: \.1s/);
  assert.match(actionCss, /@container \(max-width: 800px\)/);
  assert.match(actionCss, /border-radius: 50%/);
  assert.match(actionCss, /width: 44px/);
  assert.match(actionCss, /\.sky-root\.sky-reduce \.sky-actions \.sky-action[\s\S]{0,160}scale: 1/);
  assert.match(actionCss, /transition-duration: \.001ms !important/);
  assert.doesNotMatch(actionCss, /(^|\n)\s*\.sky-action\s*\{/, '工具栏样式必须限定在 .sky-root 内');
});

test('新样式已挂载到 SkyView，两份客户端保持一致', () => {
  assert.equal(view.includes("h('style', { key: 'skyactioncss' }, SKY_ACTION_CSS)"), true);
  assert.equal(root, lib, 'client.js 与 lib/client.js 必须逐字节一致');
});
