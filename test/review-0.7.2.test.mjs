/**
 * dsh-memory 0.7.2 修复回归测试。
 *
 * 用临时目录做端到端验证，全部只依赖 Node 内置模块，不需要宿主的
 * @deepseek-ai/* peer 包，也不需要 TypeScript 工具链。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, rename, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { resolveConfig, resolvePluginConfig } from '../dist/config.js';
import { archiveHour } from '../dist/core/time.js';
import { applyQuota } from '../dist/core/classify.js';
import { parseCandidates } from '../dist/core/validation.js';
import { containsSecret, assertClean } from '../dist/storage/scan.js';
import { assertFieldLengths, assertAllowedExtraRoots, assertAllowedRelocateTarget, safeSessionId } from '../dist/security/policy.js';
import { quotaUsage } from '../dist/storage/quota.js';
import { readQuota } from '../dist/storage/quota.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { importCandidatesBatch } from '../dist/storage/import-batch.js';
import { unlimitedImportConfig } from '../dist/import/apply.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';
import { readCursorHour, recoverTransactions } from '../dist/storage/transaction.js';
import { transactionFileStem } from '../dist/core/journal.js';
import { acquireLock, releaseLock, parseLockRecord } from '../dist/storage/lock.js';
import { createBackup, restoreBackup, parseManifest, resolveBackupDir } from '../dist/storage/backup.js';
import { relocateMemory } from '../dist/storage/relocate.js';
import { recordInjectedHits, recordAdmittedRecallEvent } from '../dist/adapters/hit-recorder.js';
import { hitHourKey } from '../dist/storage/hits.js';
import { readPending } from '../dist/storage/pending-store.js';
import { pruneRetention } from '../dist/storage/retention.js';

const NOW = '2026-11-21T10:15:00.000Z';
const HOUR = archiveHour(NOW);
const NEXT_HOUR_NOW = '2026-11-21T11:05:00.000Z';

async function workdir(prefix = 'dsh-') {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    await mkdir(dir, { recursive: true });
    return dir;
}
function candidate(key, value, extra = {}) {
    return {
        key, value, reason: '', tags: ['t1', 't2', 't3'],
        confidence: '中', pin: false, event_at: null, ...extra,
    };
}
function indexEntry(overrides = {}) {
    return {
        id: 'm-aaaaaaaaaaa', file: 'facts.md', zone: 'hot', tags: ['t1', 't2', 't3'],
        lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
        fadeCandidateAt: null, fadedAt: null, createdAt: NOW,
        topic: '主题', summary: '摘要', ...overrides,
    };
}
function bodyLine(overrides = {}) {
    return {
        id: 'm-aaaaaaaaaaa', key: '主题', value: '摘要', reason: '',
        tags: ['t1', 't2', 't3'], eventAt: null, observedAt: NOW, updatedAt: NOW,
        ...overrides,
    };
}
async function textOrNull(path) {
    try { return await readFile(path, 'utf8'); }
    catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
}

test('archiveHour 把任意时刻归一到 UTC 整点', () => {
    assert.equal(archiveHour(NOW), '2026-11-21T10:00:00.000Z');
    assert.equal(archiveHour('2026-11-21T00:00:00.000Z'), '2026-11-21T00:00:00.000Z');
    assert.throws(() => archiveHour('not-a-time'), /UTC RFC 3339/);
});

test('resolvePluginConfig 过滤插件级开关，resolveConfig 拒绝未知键', () => {
    const config = resolvePluginConfig({ auto_import: false, allow_unsafe_root: true, new_per_hour: 3 });
    assert.equal(config.new_per_hour, 3);
    assert.equal(config.max_field_chars, 4000);
    assert.deepEqual(config.allowed_import_roots, []);
    assert.throws(() => resolveConfig({ auto_import: false }), /未知配置项/);
});

test('配额账本：窗口计数与 applyQuota 的跨调用 usage', () => {
    const at = '2026-11-21T10:59:59.000Z';
    const stamps = [
        '2026-11-21T09:00:00.000Z', '2026-11-21T10:00:00.000Z',
        '2026-11-21T10:30:00.000Z', '2026-11-20T10:30:00.000Z',
        '2026-11-21T11:30:00.000Z',
    ];
    assert.deepEqual(quotaUsage(stamps, at), { hour: 2, day: 3 });
    const config = resolveConfig({ new_per_hour: 2, new_per_day: 10 });
    const classified = [
        { candidate: candidate('a', '1'), kind: 'created', existingId: null },
        { candidate: candidate('b', '2'), kind: 'created', existingId: null },
        { candidate: candidate('c', '3'), kind: 'created', existingId: null },
    ];
    // 本小时已用 1 条，new_per_hour=2 → 只剩 1 条预算。
    const result = applyQuota(classified, config, { hour: 1, day: 1 });
    assert.equal(result.accepted.length, 1);
    assert.equal(result.created, 1);
    assert.equal(result.deferred.length, 2);
});

test('统一敏感规则与字段长度/换行校验', () => {
    assert.ok(containsSecret('ghp_abcdefghijklmnopqrstuvwxyz'));
    assert.ok(containsSecret('xoxb-1234567890-abcdef'));
    assert.ok(!containsSecret('今天讨论了发布方式'));
    assert.throws(() => assertClean({ value: 'sk-abcdefghijklmnopqrstuvwxyz' }), /敏感信息/);
    assert.throws(() => assertFieldLengths(candidate('k', 'x'.repeat(4001)), 4000), /字符上限/);
    assert.throws(() => parseCandidates({ candidates: [candidate('a\nb', 'v')] }), /不得包含换行/);
});

test('路径白名单：为空即禁用，配置后才放行', async () => {
    const base = await workdir('dsh-roots-');
    const config = resolveConfig({
        allowed_import_roots: [base],
        allowed_relocate_roots: [base],
    });
    assert.deepEqual(assertAllowedExtraRoots([join(base, 'sub')], config), [join(base, 'sub')]);
    assert.throws(() => assertAllowedExtraRoots(['/etc'], config), /不在白名单/);
    assert.equal(assertAllowedRelocateTarget(join(base, 'new'), config).target, join(base, 'new'));
    assert.throws(() => assertAllowedRelocateTarget('/etc', config), /不在白名单/);

    // 白名单为空 = 禁用：不配置就不允许任何额外目录 / 迁移目标（1.3.7 起）
    const open = resolveConfig();
    assert.throws(() => assertAllowedExtraRoots([join(base, 'sub')], open), /未配置 allowed_import_roots/);
    assert.throws(() => assertAllowedRelocateTarget(join(base, 'new'), open), /未配置 allowed_relocate_roots/);
    // 不传参数仍然合法：没有额外目录就没有需要校验的东西
    assert.deepEqual(assertAllowedExtraRoots([], open), []);
    await rm(base, { recursive: true, force: true });
});

test('安全会话 id 可用于文件名', () => {
    const id = safeSessionId('session/with: bad#chars');
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.equal(id, safeSessionId('session/with: bad#chars'));
});

test('remember：创建/更新/重复 + 跨调用配额 + pending 落盘', async () => {
    const root = await workdir('dsh-remember-');
    try {
        const config = resolveConfig({ new_per_hour: 1, new_per_day: 10 });
        const first = await rememberCandidate(root, candidate('主题A', '值A'), {
            now: NOW, runId: 'run-1', config,
        });
        assert.equal(first.kind, 'created');
        assert.match(first.id, /^m-/);
        assert.equal((await readQuota(root)).length, 1);

        const updated = await rememberCandidate(root, candidate('主题A', '值A2'), {
            now: NOW, runId: 'run-2', config,
        });
        assert.equal(updated.kind, 'updated');
        assert.equal((await readQuota(root)).length, 1, '更新不应消耗新增配额');

        const duplicate = await rememberCandidate(root, candidate('主题A', '值A2'), {
            now: NOW, runId: 'run-3', config,
        });
        assert.equal(duplicate.kind, 'duplicate');

        const deferred = await rememberCandidate(root, candidate('主题B', '值B'), {
            now: NOW, runId: 'run-4', config,
        });
        assert.equal(deferred.kind, 'deferred');
        const pending = await readPending(root);
        assert.equal(pending.length, 1);
        assert.equal(pending[0].candidate.key, '主题B');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('冷区正文参与去重：faded.md 里的同主题同值判为 duplicate', async () => {
    const root = await workdir('dsh-faded-');
    try {
        const faded = indexEntry({ zone: 'faded', file: 'faded.md', fadedAt: NOW });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([faded]));
        await writeFile(join(root, 'faded.md'), `${serializeBodyLine(bodyLine())}\n`);
        const outcome = await rememberCandidate(root, candidate('主题', '摘要'), {
            now: NOW, runId: 'run-faded', config: resolveConfig(),
        });
        assert.equal(outcome.kind, 'duplicate');
        assert.equal(await textOrNull(join(root, 'facts.md')), null);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('小时归档：整点 cursor、命中消费与 pending 重放', async () => {
    const root = await workdir('dsh-archive-');
    try {
        const config = resolveConfig({ new_per_hour: 1, new_per_day: 10 });
        // 先制造一条因配额进入 pending 的候选。
        await rememberCandidate(root, candidate('主题A', '值A'), {
            now: NOW, runId: 'run-a1', config,
        });
        const deferred = await rememberCandidate(root, candidate('主题B', '值B'), {
            now: NOW, runId: 'run-a2', config,
        });
        assert.equal(deferred.kind, 'deferred');
        // 下一小时配额窗口重置，pending 应被重放并清空。
        await recordInjectedHits(root, 'session-A', NEXT_HOUR_NOW, [
            { id: 'm-whatever', score: 1, match: 'exact', clue: 'strong' },
        ]);
        const outcome = await runHourlyArchive(root, {
            now: NEXT_HOUR_NOW, clockStable: true, config, runId: 'archive-1',
        });
        assert.equal(outcome.consumedPending, 1);
        assert.equal(await readCursorHour(root), archiveHour(NEXT_HOUR_NOW));
        assert.equal((await readPending(root)).length, 0, '已消费的队列行必须被清空');
        const index = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(index.includes('主题B'));
        const shards = await readdir(join(root, 'hits', 'consumed', safeSessionId('session-A')));
        assert.ok(shards.includes(`${hitHourKey(archiveHour(NEXT_HOUR_NOW))}.log`));
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('崩溃恢复：孤儿 .done 会推进 cursor 并被清理', async () => {
    const root = await workdir('dsh-recover-');
    try {
        const hour = archiveHour(NOW);
        const stem = transactionFileStem(hour, '1');
        await mkdir(join(root, '.txn'), { recursive: true });
        await writeFile(join(root, '.txn', `${stem}.done`), '{}\n');
        const result = await recoverTransactions(root);
        assert.deepEqual(result.completed, [stem]);
        assert.deepEqual(result.recovered, []);
        assert.equal(await readCursorHour(root), hour);
        assert.deepEqual(await readdir(join(root, '.txn')), []);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('锁释放不会被过期抢占误删新持有者的锁', async () => {
    const root = await workdir('dsh-lock-');
    try {
        const lockDir = join(root, '.lock');
        const a = { runId: 'run-A', pid: process.pid, acquiredAt: NOW, heartbeatAt: NOW };
        const b = { ...a, runId: 'run-B' };
        assert.equal((await acquireLock(lockDir, a, NOW, 90)).ok, true);
        // 模拟过期抢占：把 owner.json 移走、清掉目录、由 B 重新持锁。
        await rename(join(lockDir, 'owner.json'), join(lockDir, 'owner.aside'));
        await rm(join(lockDir, 'owner.aside'), { force: true });
        await rm(lockDir, { recursive: true, force: true });
        assert.equal((await acquireLock(lockDir, b, NOW, 90)).ok, true);
        assert.equal(await releaseLock(lockDir, a.runId), false);
        const owner = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
        assert.equal(owner.runId, 'run-B');
        assert.equal(await releaseLock(lockDir, b.runId), true);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('备份/恢复：持锁往返、manifest 越界拒绝', async () => {
    const root = await workdir('dsh-backup-');
    try {
        const config = resolveConfig();
        const original = serializeIndexTable([indexEntry()]);
        await writeFile(join(root, 'INDEX.md'), original);
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine(bodyLine())}\n`);
        await writeFile(join(root, '.quota.json'), `["${NOW}"]\n`);
        const backup = await createBackup(root, { now: NOW, runId: 'backup-1' }, config);
        assert.ok(backup.manifest.files['INDEX.md']);
        assert.ok(backup.manifest.files['.quota.json']);
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([indexEntry(), {
            ...indexEntry(), id: 'm-bbbbbbbbbbb', topic: '新增', summary: '新增',
        }]));
        await mkdir(join(root, 'hits', 'junk'), { recursive: true });
        await writeFile(join(root, 'hits', 'junk', `${hitHourKey(HOUR)}.log`), 'junk\n');
        const restored = await restoreBackup(root, backup.dir, {
            now: NOW, runId: 'restore-1', config,
        });
        assert.ok(restored.restored.includes('INDEX.md'));
        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), original);
        assert.equal(await textOrNull(join(root, 'hits', 'junk', `${hitHourKey(HOUR)}.log`)), null);
        assert.throws(() => parseManifest(JSON.stringify({
            runId: 'x', archiveVersion: '1', createdAt: NOW,
            files: { '../outside.md': 'a'.repeat(64) },
        })), /路径越界/);
        assert.equal(resolveBackupDir(root, '2026-11-21-10-15-00'), join(root, 'backups', '2026-11-21-10-15-00'));
        assert.throws(() => resolveBackupDir(root, '../etc'), /路径片段无效/);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('迁移：未配置白名单时拒绝，配置后收紧', async () => {
    const base = await workdir('dsh-relocate-');
    try {
        const root = join(base, 'memory');
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([indexEntry()]));
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine(bodyLine())}\n`);

        // 默认配置：未配置白名单 = 禁用迁移（1.3.7 起）
        const deniedByDefault = await relocateMemory({
            root, target: join(base, 'outside'), config: resolveConfig(),
            now: NOW, runId: 'relocate-default',
        });
        assert.equal(deniedByDefault.ok, false);
        assert.ok(deniedByDefault.problems.some(problem => problem.includes('未配置 allowed_relocate_roots')));

        // 配置了白名单：范围外拒绝
        const denied = await relocateMemory({
            root, target: join(base, 'blocked'),
            config: resolveConfig({ allowed_relocate_roots: [join(base, 'only-here')] }),
            now: NOW, runId: 'relocate-deny',
        });
        assert.equal(denied.ok, false);
        assert.ok(denied.problems.some(problem => problem.includes('不在白名单')));

        // 白名单内放行
        const allowed = await relocateMemory({
            root, target: join(base, 'new-memory'),
            config: resolveConfig({ allowed_relocate_roots: [base] }),
            now: NOW, runId: 'relocate-ok',
        });
        assert.equal(allowed.ok, true, JSON.stringify(allowed.problems));
        assert.equal(allowed.rowsAfter, 1);
        assert.equal(await readFile(join(base, 'new-memory', 'INDEX.md'), 'utf8'),
            await readFile(join(root, 'INDEX.md'), 'utf8'));
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('批量导入：放大配置绕过频控且写入双正文读取路径', async () => {
    const root = await workdir('dsh-import-');
    try {
        const config = unlimitedImportConfig(resolveConfig({ new_per_hour: 1 }));
        const outcome = await importCandidatesBatch(root, [
            candidate('主题1', '值1'), candidate('主题2', '值2'), candidate('主题3', '值3'),
        ], { now: NOW, runId: 'import-1', config });
        assert.equal(outcome.created, 3);
        assert.equal(outcome.deferred, 0);
        assert.equal((await readQuota(root)).length, 0, '导入不消费模型频控预算');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('命中采集：注入分片与缺失 peer 时的容错', async () => {
    const root = await workdir('dsh-hits-');
    try {
        const written = await recordInjectedHits(root, 'session/with space', NOW, [
            { id: 'm-1', score: 2.5, match: 'exact', clue: 'strong' },
            { id: 'm-2', score: -1, match: 'bogus', clue: 'normal' },
        ]);
        assert.equal(written, 2);
        const shard = join(root, 'hits', safeSessionId('session/with space'), `${hitHourKey(HOUR)}.log`);
        const lines = (await readFile(shard, 'utf8')).trim().split('\n');
        assert.equal(lines.length, 2);
        assert.match(lines[0], /match=exact,score=2.5,clue=strong,stage=injected/);
        assert.match(lines[1], /match=summary,score=0,clue=normal/);
        // harness.js 的 peer 未安装时，重放消费者必须优雅返回 0 而不是抛错。
        assert.equal(await recordAdmittedRecallEvent(root, 's', { type: 'user/message' }), 0);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('facts_max_lines 到顶后新增退回 pending', async () => {
    const root = await workdir('dsh-capacity-');
    try {
        const config = resolveConfig({ facts_max_lines: 1, new_per_hour: 8 });
        const first = await rememberCandidate(root, candidate('主题1', '值1'), {
            now: NOW, runId: 'run-c1', config,
        });
        assert.equal(first.kind, 'created');
        const second = await rememberCandidate(root, candidate('主题2', '值2'), {
            now: NOW, runId: 'run-c2', config,
        });
        assert.equal(second.kind, 'deferred');
        const pending = await readPending(root);
        assert.equal(pending.length, 1);
        assert.equal(pending[0].candidate.key, '主题2');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('保留期清理：过期备份与已消费命中分片会被删除', async () => {
    const root = await workdir('dsh-retention-');
    try {
        const old = new Date(Date.parse(NOW) - 30 * 86_400_000);
        const fresh = new Date(Date.parse(NOW) - 1000);
        const backupOld = join(root, 'backups', 'old-snapshot');
        const backupFresh = join(root, 'backups', 'fresh-snapshot');
        await mkdir(backupOld, { recursive: true });
        await mkdir(backupFresh, { recursive: true });
        await writeFile(join(backupOld, 'manifest.json'), '{}\n');
        await writeFile(join(backupFresh, 'manifest.json'), '{}\n');
        await utimes(backupOld, old, old);
        await utimes(backupFresh, fresh, fresh);
        const shardDir = join(root, 'hits', 'consumed', 'session-A');
        await mkdir(shardDir, { recursive: true });
        const shard = join(shardDir, '2026-10-01-10.log');
        await writeFile(shard, 'old\n');
        await utimes(shard, old, old);
        const removed = await pruneRetention(root, resolveConfig({
            backup_keep_days: 14, stream_keep_days: 7,
        }), NOW);
        assert.equal(removed.backups, 1);
        assert.equal(removed.shards, 1);
        assert.equal(await textOrNull(join(backupOld, 'manifest.json')), null);
        assert.notEqual(await textOrNull(join(backupFresh, 'manifest.json')), null);
        assert.equal(await textOrNull(shard), null);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
