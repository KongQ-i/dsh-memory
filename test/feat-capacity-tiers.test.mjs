/**
 * 1.11.0 容量三档 + token 预算提升的回归测试。
 *
 * 钉住三件事：
 * 1. 容量五档（1000 / 1800 / 2600 / 3400 / 4200）都是**真能装满**的：冷区上限按容量自动推导，
 *    写死 500 会让 2600/3400 档永远到不了（冷区先被修剪）。
 * 2. 显式配置的 faded_max_lines 仍然以用户为准。
 * 3. 召回注入与深读的 token 预算已提升到新基线。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPACITY_TIERS, DEFAULT_CONFIG, isCapacityTier, resolveConfig } from '../dist/config.js';

test('容量档位常量：五档、冻结、可判定', () => {
    assert.deepEqual([...CAPACITY_TIERS], [1000, 1800, 2600, 3400, 4200]);
    assert.ok(Object.isFrozen(CAPACITY_TIERS));
    assert.equal(isCapacityTier(1800), true);
    assert.equal(isCapacityTier(2600), true);
    assert.equal(isCapacityTier(3400), true);
    assert.equal(isCapacityTier(2000), false);
    assert.equal(isCapacityTier(-1), false);
});

test('三个档位都是真能装满的容量（热区正文 + 冷区 = 总容量）', () => {
    for (const tier of CAPACITY_TIERS) {
        const config = resolveConfig({ memory_max_entries: tier });
        assert.equal(config.memory_max_entries, tier);
        assert.equal(
            config.facts_max_lines + config.faded_max_lines,
            tier,
            `${tier} 档：facts(${config.facts_max_lines}) + faded(${config.faded_max_lines}) 应等于总容量，否则档位形同虚设`,
        );
        // 冷区必须严格小于总容量，否则「库满后靠冷区回收腾位」这条出口失效
        assert.ok(config.faded_max_lines < tier || tier === 1);
    }
});

test('显式 faded_max_lines 以用户配置为准，不被推导覆盖', () => {
    const config = resolveConfig({ memory_max_entries: 3400, faded_max_lines: 500 });
    assert.equal(config.faded_max_lines, 500);
    // 超过总容量时仍被收敛
    const capped = resolveConfig({ memory_max_entries: 100, faded_max_lines: 999 });
    assert.equal(capped.faded_max_lines, 100);
    // 0 及以下拒绝
    assert.throws(() => resolveConfig({ faded_max_lines: 0 }), RangeError);
});

test('小容量下冷区不会被 facts 挤成 0', () => {
    for (const size of [2, 5, 17, 100]) {
        const config = resolveConfig({ memory_max_entries: size });
        assert.ok(config.faded_max_lines >= 1, `${size} 档冷区上限必须至少 1`);
        assert.ok(config.facts_max_lines <= size);
    }
});

test('token 预算基线：注入 3000 / 深读 2400 / 注入行数 120', () => {
    assert.equal(DEFAULT_CONFIG.inject_max_tokens, 3000);
    assert.equal(DEFAULT_CONFIG.deep_read_tokens, 2400);
    assert.equal(DEFAULT_CONFIG.inject_max_rows, 120);
    // 显式配置仍然可覆盖
    const custom = resolveConfig({ inject_max_tokens: 8000, deep_read_tokens: 5000 });
    assert.equal(custom.inject_max_tokens, 8000);
    assert.equal(custom.deep_read_tokens, 5000);
});