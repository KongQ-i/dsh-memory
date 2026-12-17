/**
 * 阶段 2b 回归：保留序列在入口拒绝、外部导入逐条隔离、导入只新增不覆盖（1.3.7）。
 *
 * 修之前：
 *   - parseCandidates 放行 `]` / ` ——` / ` | `，候选进了 pending.md 之后
 *     每一轮归档都在序列化时抛错（调度器吞掉），队列永久卡死；
 *   - 一个标题带 `]` 的外部 md 会让整批导入（含所有正常条目）归零；
 *   - 外部文件同主题会覆盖用户亲手确认的记忆：值、理由、标签、置信度、置顶全被改。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { parseCandidates } from '../dist/core/validation.js';
import { toRememberCandidate, sanitizeWritableText } from '../dist/core/extract-rules.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';
import { readPending } from '../dist/storage/pending-store.js';
import { applyImportSources } from '../dist/import/apply.js';
import { sanitizeFreeText, normalizeTags } from '../dist/import/sources.js';

const NOW = '2026-12-07T10:00:00.000Z';
const HOUR = '2026-12-07T10:00:00.000Z';
const DAY = 86_400_000;

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function candidate(key, value, extra = {}) {
    return { key, value, reason: '', tags: ['t1', 't2', 't3'], confidence: '中', pin: false, event_at: null, ...extra };
}

test('parseCandidates 在入口拒绝所有落盘保留序列', () => {
    assert.throws(() => parseCandidates({ candidates: [candidate('[项目] 配置', '值')] }), /右方括号/);
    assert.throws(() => parseCandidates({ candidates: [candidate('主题', '前半 —— 后半')] }), /保留序列/);
    assert.throws(() => parseCandidates({ candidates: [candidate('主题', '前半 | 后半')] }), /保留分隔符/);
    assert.throws(() => parseCandidates({ candidates: [candidate('主题', '值；tags: x')] }), /保留字段分隔序列/);
    assert.throws(() => parseCandidates({ candidates: [candidate('主题', '值', { tags: ['a', 'a', 'b'] })] }), /重复/);
    assert.throws(() => parseCandidates({ candidates: [candidate('主题', '值', { tags: ['a', 'b', 'c,d'] })] }), /逗号/);
    assert.throws(() => parseCandidates({ candidates: [candidate('主题', '值', { tags: [' a', 'b', 'c'] })] }), /空白/);
    // 正常候选仍然通过
    assert.equal(parseCandidates({ candidates: [candidate('主题', '正常值')] }).length, 1);
});

test('带保留序列的候选进不了 pending，队列不会再被卡死', async () => {
    const root = await workdir('dsh-fix2b-brick-');
    try {
        const config = resolveConfig({ new_per_hour: 1, new_per_day: 10 });
        await rememberCandidate(root, candidate('占位', '先占住本小时配额'), { now: NOW, runId: 'r0', config });
        // 关键：第二个候选含 `]`。修之前它会 deferred 进 pending，然后每轮归档都抛错。
        await assert.rejects(
            () => rememberCandidate(root, candidate('[项目] 配置', '值'), { now: NOW, runId: 'r1', config }),
            /右方括号/,
        );
        assert.equal((await readPending(root)).length, 0, '坏候选不得进入 pending.md');

        // 归档三轮都必须成功（修之前每轮都抛「属性不得包含右方括号」）。
        for (let round = 0; round < 3; round += 1) {
            const hour = new Date(Date.parse(HOUR) + round * 3_600_000).toISOString();
            const now = new Date(Date.parse(HOUR) + round * 3_600_000 + 60_000).toISOString();
            await runHourlyArchive(root, { hour, now, clockStable: true, config, runId: `${hour}#t`, counts: {} });
        }
        const cursor = JSON.parse(await readFile(join(root, 'cursor.json'), 'utf8'));
        assert.equal(cursor.last_hour, new Date(Date.parse(HOUR) + 2 * 3_600_000).toISOString(), 'cursor 必须正常推进');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('自动提取与 inbox 的候选经过 toRememberCandidate 后一定可落盘', async () => {
    const root = await workdir('dsh-fix2b-extract-');
    try {
        const config = resolveConfig();
        const raw = {
            topic: '[项目] 配置',
            summary: '值 —— 带分隔符 | 也带',
            tags: ['AI, ML', ' a ', '正常'],
            confidence: '高',
            reason: '理由；tags: 伪字段',
        };
        const candidate = toRememberCandidate(raw);
        assert.ok(!candidate.key.includes(']'));
        assert.ok(!candidate.value.includes(' ——'));
        assert.ok(!candidate.value.includes(' | '));
        assert.ok(candidate.tags.every(tag => !tag.includes(',') && tag === tag.trim()));
        assert.ok(candidate.tags.length >= 3 && candidate.tags.length <= 6);
        const outcome = await rememberCandidate(root, candidate, { now: NOW, runId: 'r1', config });
        assert.equal(outcome.kind, 'created');
        assert.match(sanitizeWritableText('a]b —— c | d'), /a］b/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('外部导入：坏条目只毁自己，其余正常条目照常写入', async () => {
    const root = await workdir('dsh-fix2b-isolate-root-');
    const home = await workdir('dsh-fix2b-isolate-home-');
    try {
        const config = resolveConfig();
        const dir = join(home, '.claude', 'memory');
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'good-1.md'), '# 正常标题一\n\n这是一条完全正常的外部记忆正文，内容足够长。', 'utf8');
        await writeFile(join(dir, 'good-2.md'), '# 正常标题二\n\n这是另一条完全正常的外部记忆正文，内容足够长。', 'utf8');
        await writeFile(join(dir, 'bad.md'), '# 标题] 带右括号\n\n这条的标题含右方括号，但正文本身没问题。', 'utf8');

        const result = await applyImportSources({ root, config, scanHome: home });
        assert.equal(result.imported, 3, '坏标题被改写后三条都能写入，不再整批归零');
        const facts = await readFile(join(root, 'facts.md'), 'utf8');
        assert.ok(facts.includes('正常标题一'));
        assert.ok(facts.includes('正常标题二'));
        assert.ok(facts.includes('标题］ 带右括号'), '坏标题必须被改写成可落盘形式');
        assert.ok(!facts.includes('标题] 带右括号'));
    }
    finally {
        await rm(root, { recursive: true, force: true });
        await rm(home, { recursive: true, force: true });
    }
});

test('历史遗留的坏 pending 行会被隔离到 reconcile.log，归档自愈', async () => {
    const root = await workdir('dsh-fix2b-quarantine-');
    try {
        const config = resolveConfig({ batch_total: 24, new_per_hour: 8, new_per_day: 48 });
        await mkdir(root, { recursive: true });
        // 模拟旧版本写进来的坏行：key 含 `]`。
        const { renderPending } = await import('../dist/storage/pending-store.js');
        await writeFile(join(root, 'pending.md'), renderPending([
            {
                candidate: { key: '[项目] 配置', value: '旧版本放进来的坏候选', reason: '', tags: ['a', 'b', 'c'], confidence: '中', pin: false, event_at: null },
                status: { kind: 'queued' }, queuedAt: NOW, session: 'archive', runId: 'legacy',
            },
            {
                candidate: { key: '正常主题', value: '正常的排队候选', reason: '', tags: ['a', 'b', 'c'], confidence: '中', pin: false, event_at: null },
                status: { kind: 'queued' }, queuedAt: NOW, session: 'archive', runId: 'legacy',
            },
        ]), 'utf8');
        const outcome = await runHourlyArchive(root, {
            hour: HOUR, now: NOW, clockStable: true, config, runId: `${HOUR}#t`, counts: {},
        });
        assert.equal(outcome.consumedPending, 1, '正常行必须被重放');
        assert.equal((await readPending(root)).length, 0, '坏行被隔离后队列清空');
        const log = await readFile(join(root, 'reconcile.log'), 'utf8');
        assert.match(log, /pending-quarantine/);
        assert.equal(JSON.parse(await readFile(join(root, 'cursor.json'), 'utf8')).last_hour, HOUR, '归档必须正常提交');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('外部导入绝不覆盖已有记忆（值/理由/标签/置信度/置顶都保持原样）', async () => {
    const root = await workdir('dsh-fix2b-noverwrite-root-');
    const home = await workdir('dsh-fix2b-noverwrite-home-');
    try {
        const config = resolveConfig();
        const created = new Date(Date.parse(NOW) - 5 * DAY).toISOString();
        const entry = {
            id: 'm-curated0001', file: 'facts.md', zone: 'hot', tags: ['回复', '语言', '约定'],
            lastReinforcedAt: created, rep: 0, confidence: '高', pin: true,
            fadeCandidateAt: null, fadedAt: null, createdAt: created,
            topic: '回复语言', summary: '用户要求一律用中文回复',
        };
        const body = {
            id: 'm-curated0001', key: '回复语言', value: '用户要求一律用中文回复', reason: '用户明确要求',
            tags: ['回复', '语言', '约定'], eventAt: null, observedAt: created, updatedAt: created,
        };
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([entry]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine(body)}\n`, 'utf8');

        const dir = join(home, '.claude', 'memory');
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'reply.md'), '# 回复语言\n\nReply in English only.', 'utf8');

        const result = await applyImportSources({ root, config, scanHome: home });
        assert.equal(result.imported, 0, '同主题不得写入');
        assert.equal(result.conflicted, 1, '必须计入 conflicted');

        const facts = await readFile(join(root, 'facts.md'), 'utf8');
        assert.ok(facts.includes('用户要求一律用中文回复'), '值不能被覆盖');
        assert.ok(!facts.includes('Reply in English only.'));
        assert.ok(facts.includes('用户明确要求'), '理由不能被覆盖');
        const row = (await readFile(join(root, 'INDEX.md'), 'utf8')).split('\n').find(l => l.includes('m-curated0001'));
        const cells = row.split('|').map(c => c.trim());
        assert.equal(cells[4], '回复,语言,约定', '标签不能被替换');
        assert.equal(cells[7], '高', '置信度不能被降级');
        assert.equal(cells[8], '1', '置顶不能被取消');
    }
    finally {
        await rm(root, { recursive: true, force: true });
        await rm(home, { recursive: true, force: true });
    }
});

test('外部标题与标签里的保留序列被改写而不是让整批失败', () => {
    assert.equal(sanitizeFreeText('A | B'), 'A / B');
    assert.equal(sanitizeFreeText('标题] 带括号'), '标题］ 带括号');
    assert.equal(sanitizeFreeText('值 —— 分隔'), '值 — 分隔');
    const tags = normalizeTags(['AI, ML', 'x | y'], 'claude');
    assert.ok(tags.every(tag => !tag.includes(',') && !tag.includes(' | ') && !tag.includes(']')));
    assert.ok(tags.length >= 3 && tags.length <= 6);
});

test('扫描时跳过当前正在使用的记忆库，不会自己导入自己', async () => {
    const home = await workdir('dsh-fix2b-self-home-');
    const root = join(home, '.dsh', 'memory');
    try {
        const config = resolveConfig();
        const created = new Date(Date.parse(NOW) - 5 * DAY).toISOString();
        const entry = {
            id: 'm-self00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: created, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: created, topic: '自己的记忆', summary: '值里带 | 竖线',
        };
        const body = {
            id: 'm-self00000001', key: '自己的记忆', value: '值里带 / 竖线', reason: '',
            tags: ['a', 'b', 'c'], eventAt: null, observedAt: created, updatedAt: created,
        };
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([entry]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine(body)}\n`, 'utf8');

        const result = await applyImportSources({ root, config, scanHome: home });
        assert.equal(result.scanned, 0, '自己的库不能出现在外部源里');
        assert.equal(result.imported, 0);
        const facts = await readFile(join(root, 'facts.md'), 'utf8');
        assert.ok(facts.includes('值里带 / 竖线'), '自己的内容不能被改写');
        assert.ok(!facts.includes('外部导入'), '自己的条目不能被打上导入标记');
    }
    finally {
        await rm(home, { recursive: true, force: true });
    }
});
