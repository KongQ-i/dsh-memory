/**
 * 记忆日历月份键回归：数据键与渲染网格必须同为 1 基月份。
 *
 * 历史缺陷：统计时用 Date#getMonth()（0 基）拼出 `month * 100 + day`，
 * 渲染时用 1~12 的月份编号查同一张表，整月错位一个月；
 * 12 月的数据被画到 11 月，导致 11/19 之后整段空白。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const rootSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const libSource = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');

test('日历统计与今日键都用 1 基月份，两个前端产物一致', () => {
  assert.equal(rootSource, libSource, 'client.js 与 lib/client.js 必须逐字节一致');
  assert.match(rootSource, /const key = \(d\.getMonth\(\) \+ 1\) \* 100 \+ d\.getDate\(\);/);
  assert.doesNotMatch(rootSource, /const key = d\.getMonth\(\) \* 100 \+ d\.getDate\(\);/);
  assert.match(rootSource, /today: \(now\.getMonth\(\) \+ 1\) \* 100 \+ now\.getDate\(\)/);
  assert.match(rootSource, /earliest === null \? \(now\.getMonth\(\) \+ 1\) \* 100 \+ now\.getDate\(\) : earliest/);
});
