/**
 * 热区容量 = 记忆上限的 18%（180 / 324 / 468 / 612 / 756）。
 *
 * 钉住四件事：
 * 1. 五档都能算出对应的热区上限；
 * 2. 热区正文行数与热区条数 1:1，不会出现「热区能装 324 条、facts.md 只让写 200 行」；
 * 3. 显式配置仍然以用户为准（老 profile 里存着 index_max_rows=120 的照旧生效）；
 * 4. 小容量库不会因为 18% 推导出负数或超出总容量。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPACITY_TIERS, resolveConfig } from '../dist/config.js';

const EXPECTED_HOT = { 1000: 180, 1800: 324, 2600: 468, 3400: 612, 4200: 756 };

test('热区上限 = 总容量的 18%', () => {
    for (const tier of CAPACITY_TIERS) {
        const config = resolveConfig({ memory_max_entries: tier });
        assert.equal(config.index_max_rows, EXPECTED_HOT[tier], `${tier} 档热区上限`);
    }
});

test('热区正文行数跟随热区条数（1:1）', () => {
    for (const tier of CAPACITY_TIERS) {
        const config = resolveConfig({ memory_max_entries: tier });
        assert.equal(config.facts_max_lines, config.index_max_rows);
    }
});

test('容量仍然装得满：热区正文 + 冷区 = 总容量', () => {
    for (const tier of CAPACITY_TIERS) {
        const config = resolveConfig({ memory_max_entries: tier });
        assert.equal(config.facts_max_lines + config.faded_max_lines, tier);
    }
});

test('显式 index_max_rows / facts_max_lines 不被推导覆盖', () => {
    const config = resolveConfig({ memory_max_entries: 1800, index_max_rows: 120, facts_max_lines: 200 });
    assert.equal(config.index_max_rows, 120);
    assert.equal(config.facts_max_lines, 200);
    // 只显式给热区行数时，正文行数跟着它走
    const onlyHot = resolveConfig({ memory_max_entries: 1800, index_max_rows: 90 });
    assert.equal(onlyHot.facts_max_lines, 90);
});

test('小容量库：热区不超过总容量，也不为零', () => {
    for (const size of [1, 2, 5, 10, 50, 100]) {
        const config = resolveConfig({ memory_max_entries: size });
        assert.ok(config.index_max_rows >= 1 && config.index_max_rows <= size);
        assert.ok(config.facts_max_lines >= 1 && config.facts_max_lines <= size);
    }
});