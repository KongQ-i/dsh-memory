/**
 * 1.5.0 容量天花板 + 提取水位修复的回归测试。
 *
 * 钉住两件事：
 * 1. memory_max_entries 是真正的总条数上限——移冷不减少条数，必须走删除通道；
 * 2. 提取调用被 max-tokens 截断时不再推进水位（否则那段对话被永久跳过）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig, DEFAULT_CONFIG } from '../dist/config.js';
import { planCapacity, proposeCapacityTrash, proposeCapacityTransitions } from '../dist/core/capacity.js';
import { planHour } from '../dist/core/plan-hour.js';
import { createDecayPolicy } from '../dist/core/decay.js';
import { createAutoExtractor } from '../dist/adapters/auto-extract.js';

const NOW = '2026-11-21T10:15:00.000Z';

function entry(id, zone, ageHours, extra = {}) {
    const at = new Date(Date.parse(NOW) - ageHours * 3_600_000).toISOString();
    return {
        id,
        file: zone === 'faded' ? 'faded.md' : 'facts.md',
        zone,
        tags: ['测试'],
        lastReinforcedAt: at,
        rep: 0,
        confidence: '高',
        pin: false,
        fadeCandidateAt: zone === 'faded' ? null : null,
        fadedAt: zone === 'faded' ? at : null,
        createdAt: at,
        topic: `主题-${id}`,
        summary: `摘要-${id}`,
        ...extra,
    };
}

test('memory_max_entries 默认 1800，且是热区/正文上限的天花板', () => {
    assert.equal(DEFAULT_CONFIG.memory_max_entries, 1800);
    // 显式配得比总容量大时被收敛，避免绕过总上限
    const capped = resolveConfig({ memory_max_entries: 10, index_max_rows: 500, facts_max_lines: 500 });
    assert.equal(capped.index_max_rows, 10);
    assert.equal(capped.facts_max_lines, 10);
    // 配得比总容量小时保持用户的值
    const small = resolveConfig({ memory_max_entries: 1800, index_max_rows: 120 });
    assert.equal(small.index_max_rows, 120);
    // 0 及以下拒绝
    assert.throws(() => resolveConfig({ memory_max_entries: 0 }), RangeError);
});

test('总容量超限时真的删条目，而不是只移冷', () => {
    const config = resolveConfig({ memory_max_entries: 5, index_max_rows: 120, protect_hours: 0 });
    const decay = createDecayPolicy(config);
    const entries = [
        entry('h1', 'hot', 100),
        entry('h2', 'hot', 90),
        entry('h3', 'hot', 80),
        entry('f1', 'faded', 700),
        entry('f2', 'faded', 600),
        entry('f3', 'faded', 500),
        entry('f4', 'faded', 400),
    ];
    const plan = planCapacity({ entries, now: NOW, clockStable: true, config });
    // 2.6.0 满库缓冲：超出 2 条回收后恰好停在 5 == memory_max_entries，
    // 再按容量约 5%（至少 1 条）回收最弱冷区腾出可写缓冲，使准入恢复。
    assert.equal(plan.transitions.length, 3, '超出 2 条 + 满库缓冲 1 条');
    assert.ok(plan.transitions.every(t => t.kind === 'trash'), '总容量压力必须走删除通道');
    assert.equal(plan.entries.length, 4, '删完留出 1 条缓冲');
    // 先删冷区，且冷区里最弱的先走
    const trashed = plan.transitions.map(t => t.id).sort();
    assert.deepEqual(trashed, ['f1', 'f2', 'f3']);
    assert.equal(plan.admissionPaused, false, '留出缓冲后不再暂停准入');
});

test('总容量未超限时不产生任何删除', () => {
    const config = resolveConfig({ memory_max_entries: 1800 });
    const decay = createDecayPolicy(config);
    const entries = [entry('h1', 'hot', 100), entry('f1', 'faded', 700)];
    assert.deepEqual(proposeCapacityTrash({ entries, now: NOW, decay, config }), []);
});

test('置顶与保护期内的条目不会被容量删除', () => {
    const config = resolveConfig({ memory_max_entries: 2, protect_hours: 24 });
    const entries = [
        entry('pinned', 'faded', 900, { pin: true }),
        entry('fresh', 'hot', 1),      // 保护期内
        entry('old1', 'faded', 800),
        entry('old2', 'faded', 700),
    ];
    const plan = planCapacity({ entries, now: NOW, clockStable: true, config });
    const ids = plan.transitions.map(t => t.id);
    assert.ok(!ids.includes('pinned'), '置顶不得被删');
    assert.ok(!ids.includes('fresh'), '保护期内不得被删');
    assert.equal(plan.transitions.length, 2);
});

test('总容量压力下准入侧也停止新增', () => {
    const config = resolveConfig({ memory_max_entries: 3, protect_hours: 0 });
    const entries = [entry('h1', 'hot', 100), entry('h2', 'hot', 90), entry('h3', 'hot', 80), entry('h4', 'hot', 70)];
    const plan = planHour({ entries, hits: new Map(), now: NOW, clockStable: true, config });
    // 4 条 > 3，删掉 1 条后正好等于上限。
    assert.equal(plan.entries.length, 3);
    // 正好等于上限时新增同样会被挡住（admit 的判据是 >=），所以这里必须如实报暂停；
    // 旧断言写 false，导致「库停在上限上」这个状态在报告和面板里完全不可见。
    assert.equal(plan.admissionPaused, true);
    // 但如果删不动（全部置顶），就必须暂停准入
    const pinned = entries.map(e => ({ ...e, pin: true }));
    const stuck = planHour({ entries: pinned, hits: new Map(), now: NOW, clockStable: true, config });
    assert.equal(stuck.entries.length, 4);
    assert.equal(stuck.admissionPaused, true);
});

test('时钟不稳时不做容量删除，但仍标记准入暂停', () => {
    const config = resolveConfig({ memory_max_entries: 2 });
    const entries = [entry('h1', 'hot', 100), entry('h2', 'hot', 90), entry('h3', 'hot', 80)];
    const plan = planCapacity({ entries, now: NOW, clockStable: false, config });
    assert.equal(plan.transitions.length, 0);
    assert.equal(plan.admissionPaused, true);
    assert.equal(plan.warning, 'clock-warn');
});

test('容量提案与热区降级可以同时发生', () => {
    const config = resolveConfig({ memory_max_entries: 4, index_max_rows: 2, crowded_demote_rows: 5, protect_hours: 0 });
    const entries = [
        entry('h1', 'hot', 100), entry('h2', 'hot', 90), entry('h3', 'hot', 80),
        entry('f1', 'faded', 700), entry('f2', 'faded', 600),
    ];
    const decay = createDecayPolicy(config);
    const proposed = proposeCapacityTransitions({ entries, now: NOW, decay, config });
    assert.ok(proposed.some(t => t.kind === 'crowded'), '热区超限要有降级');
    assert.ok(proposed.some(t => t.kind === 'trash'), '总容量超限要有删除');
});

// --- 提取：max-tokens 截断不得推进水位 ---

function message(id, role, text, kind = role === 'user' ? 'user' : 'model') {
    return { id, role, content: [{ type: 'text', text }], source: { kind } };
}

function makeExtractor(root, llm) {
    return createAutoExtractor({
        root,
        llm,
        config: { extract_idle_minutes: 10, extract_min_messages: 2 },
        resolveModel: () => ({ provider: 'p', model: 'm' }),
        now: () => NOW,
        log: { debug() {}, info() {}, warn() {}, error() {} },
    });
}

function truncatingLlm() {
    const calls = [];
    return {
        calls,
        stream(options) {
            calls.push(options);
            return (async function* () {
                // 复现实测形态：推理 token 吃满预算，正文零输出，finish 是 max-tokens
                yield { type: 'reasoning-delta', index: 0, text: '思考'.repeat(200) };
                yield { type: 'finish', reason: { kind: 'max-tokens' } };
            })();
        },
    };
}

test('max-tokens 截断：不推进水位，缓冲保留等待重试', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-trunc-'));
    try {
        const llm = truncatingLlm();
        const extractor = makeExtractor(root, llm);
        extractor.recordBatch('s1', [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好')]);
        const [first] = await extractor.flush({ force: true });
        assert.equal(first.skipped, 'truncated');
        // 水位没动、缓冲还在：下一轮还会重试这段对话
        assert.equal(extractor.status()[0].watermark, null);
        assert.equal(extractor.status()[0].buffered, 2);
        const [second] = await extractor.flush({ force: true });
        assert.equal(second.skipped, 'truncated');
        assert.equal(llm.calls.length, 2);
        extractor.dispose();
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('max-tokens 连错 3 次后放弃本轮并推进水位，避免无限烧模型', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-trunc3-'));
    try {
        const llm = truncatingLlm();
        const extractor = makeExtractor(root, llm);
        extractor.recordBatch('s1', [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好')]);
        for (let i = 0; i < 3; i += 1) {
            const [result] = await extractor.flush({ force: true });
            assert.equal(result.skipped, 'truncated');
        }
        assert.equal(llm.calls.length, 3, '只烧 3 次');
        // 放弃后缓冲清空、水位推进
        assert.equal(extractor.status()[0].buffered, 0);
        assert.equal(extractor.status()[0].watermark, 'a1');
        const [after] = await extractor.flush({ force: true });
        assert.equal(after.skipped, 'too-few');
        assert.equal(llm.calls.length, 3);
        extractor.dispose();
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('提取调用不指定推理档位并给足 token 预算', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-budget-'));
    try {
        const calls = [];
        const llm = {
            stream(options) {
                calls.push(options);
                return (async function* () {
                    yield { type: 'text-delta', index: 0, text: '[]' };
                    yield { type: 'finish', reason: { kind: 'stop' } };
                })();
            },
        };
        const extractor = makeExtractor(root, llm);
        extractor.recordBatch('s1', [message('u1', 'user', '随便聊聊'), message('a1', 'assistant', '好')]);
        await extractor.flush({ force: true });
        assert.equal(calls.length, 1);
        assert.ok(calls[0].maxTokens >= 4000, `预算应 ≥4000，实际 ${calls[0].maxTokens}`);
        // 宿主只接受模型真实支持的档位；写死 'none' 会被提供方以 UNSUPPORTED_REASONING_EFFORT 拒绝。
        // 省略该字段，让适配器按模型自身能力走默认策略。
        assert.equal(Object.hasOwn(calls[0], 'reasoningEffort'), false);
        extractor.dispose();
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
