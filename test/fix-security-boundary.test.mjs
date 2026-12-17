/**
 * 阶段 4a 回归：安全边界（1.3.7）。
 *
 * 修之前：
 *   - 白名单为空等于不限制：模型可用 memory_relocate 把整个库复制到任意目录，
 *     用 memory_import_apply{extra_roots} 读取本机任意目录的 .md 再读回来；
 *   - 标签从不扫敏感信息：ghp_… 放进标签就原样落盘，之后每次召回都注入对话；
 *   - 敏感规则区分大小写、缺 JWT / sk-ant- / AIza，base64 可绕过；
 *   - 迁移失败会留下半成品目标目录，之后永远重试不了。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { assertAllowedExtraRoots, assertAllowedRelocateTarget } from '../dist/security/policy.js';
import { containsSecret } from '../dist/storage/scan.js';
import { createMemoryTools } from '../dist/plugin/tools.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { relocateMemory } from '../dist/storage/relocate.js';

const NOW = '2026-12-07T10:00:00.000Z';

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function candidate(key, value, extra = {}) {
    return { key, value, reason: '', tags: ['t1', 't2', 't3'], confidence: '中', pin: false, event_at: null, ...extra };
}

test('白名单为空时，模型无法把记忆库复制到任意目录', async () => {
    const base = await workdir('dsh-fix4a-relocate-');
    try {
        const root = join(base, 'vault');
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([{
            id: 'm-secret00001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: NOW, rep: 0, confidence: '高', pin: true,
            fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '私人内容', summary: '用户的私人记忆正文',
        }]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine({
            id: 'm-secret00001', key: '私人内容', value: '用户的私人记忆正文', reason: '',
            tags: ['a', 'b', 'c'], eventAt: null, observedAt: NOW, updatedAt: NOW,
        })}\n`, 'utf8');

        // 默认配置（白名单为空）：模型调用必须被拒，库不能落地到任意外部目录。
        const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(t => [t.name, t]));
        const outside = join(base, 'outside', 'nested');
        await assert.rejects(
            () => tools.memory_relocate.execute({ target: outside }),
            /未配置 allowed_relocate_roots/,
        );
        await assert.rejects(() => readdir(outside), /ENOENT/, '目标目录不能被创建');

        // allow_unsafe_target 不再是模型可用的绕过开关（参数已移除）
        await assert.rejects(
            () => tools.memory_relocate.execute({ target: outside, allow_unsafe_target: true }),
            /未配置 allowed_relocate_roots/,
        );
        // UNC 同样拒绝
        assert.throws(() => assertAllowedRelocateTarget('\\\\host\\share\\x', resolveConfig()), /网络路径|未配置/);
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('白名单为空时，模型无法读取本机任意目录', async () => {
    const base = await workdir('dsh-fix4a-import-');
    try {
        const root = join(base, 'vault');
        const secretDir = join(base, 'private');
        await mkdir(root, { recursive: true });
        await mkdir(secretDir, { recursive: true });
        await writeFile(join(secretDir, 'private.md'), '# 私人笔记\n\n这是一份不该被读取的私人文档内容。', 'utf8');

        const tools = Object.fromEntries(createMemoryTools(root, resolveConfig()).map(t => [t.name, t]));
        await assert.rejects(
            () => tools.memory_import_apply.execute({ extra_roots: [secretDir] }),
            /未配置 allowed_import_roots/,
        );
        assert.throws(() => assertAllowedExtraRoots([secretDir], resolveConfig()), /未配置 allowed_import_roots/);

        // 配置白名单后，范围内放行、范围外拒绝
        const allowed = resolveConfig({ allowed_import_roots: [base] });
        assert.deepEqual(assertAllowedExtraRoots([secretDir], allowed), [secretDir]);
        assert.throws(() => assertAllowedExtraRoots([join(base, '..', 'elsewhere')], allowed), /不在白名单/);
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('标签里的密钥会被拒绝写入', async () => {
    const root = await workdir('dsh-fix4a-tagsecret-');
    try {
        const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123';
        await assert.rejects(
            () => rememberCandidate(root, candidate('部署凭据', '普通正文内容', { tags: [token, 'b', 'c'] }), {
                now: NOW, runId: 'r1', config: resolveConfig(),
            }),
            /敏感信息/,
        );
        const facts = await readFile(join(root, 'facts.md'), 'utf8').catch(() => '');
        assert.ok(!facts.includes(token), '密钥不能落盘');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('敏感规则大小写不敏感，并覆盖 JWT / sk-ant- / AIza', () => {
    // 大小写
    assert.ok(containsSecret('GHP_abcdefghijklmnopqrstuvwxyz'));
    assert.ok(containsSecret('SK-abcdefghijklmnopqrstuvwxyz'));
    assert.ok(containsSecret('akiaABCDEFGHIJKLMNOP'));
    // 新增规则
    assert.ok(containsSecret('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk'));
    assert.ok(containsSecret('sk-ant-api03-abcdefghijklmnopqrstuvwxyz'));
    assert.ok(containsSecret('AIzaSyA1234567890abcdefghijklmnopqrstuv'));
    // 普通中文记忆不能误判
    assert.ok(!containsSecret('今天讨论了发布方式与版本号规则'));
    assert.ok(!containsSecret('不省 Token，只求最好'));
});

test('迁移失败时不留半成品目标目录，可以直接重试', async () => {
    const base = await workdir('dsh-fix4a-halfcopy-');
    try {
        const root = join(base, 'vault');
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([{
            id: 'm-aaa00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '主题', summary: '摘要',
        }]), 'utf8');
        // 目标非空 → 拒绝，且不清理别人的文件。
        const busy = join(base, 'busy');
        await mkdir(busy, { recursive: true });
        await writeFile(join(busy, 'notes.txt'), 'hello', 'utf8');
        const denied = await relocateMemory({
            root, target: busy, config: resolveConfig({ allowed_relocate_roots: [base] }),
            now: NOW, runId: 'r1',
        });
        assert.equal(denied.ok, false);
        assert.deepEqual(await readdir(busy), ['notes.txt'], '非空目标不能被改动');

        // 空目标：成功复制
        const good = join(base, 'good');
        const ok = await relocateMemory({
            root, target: good, config: resolveConfig({ allowed_relocate_roots: [base] }),
            now: NOW, runId: 'r2',
        });
        assert.equal(ok.ok, true, JSON.stringify(ok.problems));
        assert.ok((await readdir(good)).includes('INDEX.md'));
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('迁移不会把符号链接带进新库', async () => {
    const base = await workdir('dsh-fix4a-symlink-');
    try {
        const root = join(base, 'vault');
        const outside = join(base, 'outside.txt');
        await mkdir(root, { recursive: true });
        await writeFile(outside, '根外的内容', 'utf8');
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([{
            id: 'm-aaa00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '主题', summary: '摘要',
        }]), 'utf8');
        const { symlink } = await import('node:fs/promises');
        await symlink(outside, join(root, 'escape.txt')).catch(() => undefined);

        const target = join(base, 'target');
        const result = await relocateMemory({
            root, target, config: resolveConfig({ allowed_relocate_roots: [base] }),
            now: NOW, runId: 'r1',
        });
        // 无论成功还是中止，新库里都不能有指向根外的链接。
        let linked = false;
        try {
            const { lstat } = await import('node:fs/promises');
            linked = (await lstat(join(target, 'escape.txt'))).isSymbolicLink();
        }
        catch {
            linked = false;
        }
        assert.equal(linked, false, '新库不能含符号链接');
        if (!result.ok)
            assert.ok(result.problems.some(p => p.includes('符号链接')), JSON.stringify(result.problems));
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});
