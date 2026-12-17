/**
 * 阶段 3 回归：锁自愈（1.3.7）。
 *
 * 修之前三个场景会让所有写入永久瘫痪且无自愈路径：
 *   - 过期锁抢占时旁路文件名拼了含 `:` 的 runId，Windows 下 rename 必失败 → 归档锁永久卡死；
 *   - 崩溃在 mkdir 与写 owner.json 之间留下的空 .lock 目录，永远报「锁被其他进程持有」；
 *   - .lock 里残留原子写临时文件，rmdir 永远 ENOTEMPTY，同样永久卡死。
 * 另修：心跳可能覆盖新持有者的 owner.json 造成双写。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    acquireLock, releaseLock, heartbeatLock, isHeldBy, withArchiveLock, parseLockRecord,
} from '../dist/storage/lock.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { resolveConfig } from '../dist/config.js';

const NOW = '2026-12-07T10:00:00.000Z';
const TTL = 90;

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function record(runId, overrides = {}) {
    return { runId, pid: process.pid, acquiredAt: NOW, heartbeatAt: NOW, ...overrides };
}

test('归档风格的 runId（含冒号）也能抢占过期锁', async () => {
    const root = await workdir('dsh-fix3-colon-');
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, 'owner.json'), JSON.stringify(record('old', {
            acquiredAt: '2026-12-07T08:00:00.000Z', heartbeatAt: '2026-12-07T08:00:00.000Z',
        })), 'utf8');
        const result = await acquireLock(lockDir, record('2026-12-07T10:00:00.000Z#scheduler'), NOW, TTL);
        assert.equal(result.ok, true, '过期锁必须能被归档抢占');
        assert.equal(result.reclaimed, true);
        const owner = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
        assert.equal(owner.runId, '2026-12-07T10:00:00.000Z#scheduler');
        // 目录里不能残留旁路文件
        assert.deepEqual((await readdir(lockDir)).sort(), ['owner.json']);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('空 .lock 目录（mkdir 后崩溃）按年龄回收，记忆写入不再永久失败', async () => {
    const root = await workdir('dsh-fix3-empty-');
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        // 目录 mtime 拨到很久以前，模拟崩溃残留。
        const old = new Date(Date.parse(NOW) - 10 * 60_000);
        await utimes(lockDir, old, old);

        const outcome = await rememberCandidate(root, {
            key: '主题', value: '一条正常的记忆正文', reason: '', tags: ['a', 'b', 'c'],
            confidence: '中', pin: false, event_at: null,
        }, { now: NOW, runId: 'r1', config: resolveConfig() });
        assert.equal(outcome.kind, 'created', '锁必须自愈，写入成功');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('.lock 里残留原子写临时文件也能回收', async () => {
    const root = await workdir('dsh-fix3-tmp-');
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, 'owner.json'), JSON.stringify(record('old', {
            acquiredAt: '2026-12-07T08:00:00.000Z', heartbeatAt: '2026-12-07T08:00:00.000Z',
        })), 'utf8');
        await writeFile(join(lockDir, '.owner.json.11111111-2222-3333-4444-555555555555.tmp'), '', 'utf8');
        const old = new Date(Date.parse(NOW) - 10 * 60_000);
        await utimes(lockDir, old, old);

        const result = await acquireLock(lockDir, record('remember-abc'), NOW, TTL);
        assert.equal(result.ok, true, '残留临时文件不能永久卡死锁');
        assert.deepEqual((await readdir(lockDir)).sort(), ['owner.json'], '残留必须被清掉');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('未过期的无 owner 锁目录不抢（别人可能正在建锁）', async () => {
    const root = await workdir('dsh-fix3-fresh-');
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        // mtime 是「现在」：不应被抢。
        const result = await acquireLock(lockDir, record('r1'), new Date().toISOString(), TTL);
        assert.equal(result.ok, false);
        assert.equal(await isHeldBy(lockDir, 'r1'), false);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('心跳不会覆盖新持有者的 owner.json', async () => {
    const root = await workdir('dsh-fix3-beat-');
    try {
        const lockDir = join(root, '.lock');
        const holder = record('holder-A');
        assert.equal((await acquireLock(lockDir, holder, NOW, TTL)).ok, true);

        // 模拟 A 卡顿后被 B 抢占：把 A 的 owner 移走，由 B 重新持锁。
        await rm(join(lockDir, 'owner.json'), { force: true });
        await rm(lockDir, { recursive: true, force: true });
        const preemptor = record('holder-B');
        assert.equal((await acquireLock(lockDir, preemptor, NOW, TTL)).ok, true);

        // A 的迟到心跳：必须失败且不能动 B 的记录。
        const beat = await heartbeatLock(lockDir, holder.runId, '2026-12-07T10:00:30.000Z');
        assert.equal(beat, null, '非持有者拿不到续期结果');
        const owner = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
        assert.equal(owner.runId, 'holder-B', '新持有者的记录不能被覆盖');
        assert.equal(await isHeldBy(lockDir, 'holder-B'), true);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('持有者自己的心跳正常续期', async () => {
    const root = await workdir('dsh-fix3-beat-ok-');
    try {
        const lockDir = join(root, '.lock');
        const holder = record('holder-A');
        await acquireLock(lockDir, holder, NOW, TTL);
        const beat = await heartbeatLock(lockDir, holder.runId, '2026-12-07T10:00:30.000Z');
        assert.ok(beat);
        assert.equal(beat.heartbeatAt, '2026-12-07T10:00:30.000Z');
        const owner = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
        assert.equal(owner.runId, 'holder-A');
        assert.equal(owner.heartbeatAt, '2026-12-07T10:00:30.000Z');
        assert.deepEqual((await readdir(lockDir)).sort(), ['owner.json'], '旁路文件必须清掉');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('withArchiveLock 的 assertHeld 在被抢占后中止', async () => {
    const root = await workdir('dsh-fix3-assertheld-');
    try {
        const lockDir = join(root, '.lock');
        const holder = record('holder-A');
        await assert.rejects(
            () => withArchiveLock(lockDir, holder, { now: NOW, ttlSeconds: TTL, heartbeatSeconds: 5 }, async (assertHeld) => {
                // 任务执行到一半被别人抢走。
                await rm(join(lockDir, 'owner.json'), { force: true });
                await rm(lockDir, { recursive: true, force: true });
                await acquireLock(lockDir, record('holder-B'), NOW, TTL);
                await assertHeld();
                return 'should-not-reach';
            }),
            /已被其他进程抢占/,
        );
        // B 的锁不能被 A 的 finally 释放掉
        assert.equal(await isHeldBy(lockDir, 'holder-B'), true);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('正常的持锁执行与释放不受影响', async () => {
    const root = await workdir('dsh-fix3-normal-');
    try {
        const lockDir = join(root, '.lock');
        const holder = record('holder-A');
        const value = await withArchiveLock(lockDir, holder, { now: NOW, ttlSeconds: TTL, heartbeatSeconds: 5 }, async (assertHeld) => {
            await assertHeld();
            return 42;
        });
        assert.equal(value, 42);
        await assert.rejects(() => stat(lockDir), /ENOENT/, '锁目录必须被清掉');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
