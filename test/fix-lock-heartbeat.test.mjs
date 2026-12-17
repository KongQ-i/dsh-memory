/**
 * 阶段 4 回归：锁心跳窗口与损坏记录（1.3.8）。
 *
 * 修之前的两个缺陷：
 *   1. releaseLock 读到 owner.json 就收工，而心跳会把它 rename 到旁路名再写回；
 *      窗口里 releaseLock 得到 null 直接 return false，没人 rmdir，留下
 *      「目录在 + owner.json 有效」的僵尸锁，lock_ttl_s 内所有写入都报锁被占用
 *      （实测 240 次里 189 次复现）。
 *   2. owner.json 内容损坏（torn JSON / 多字段 / 字段改名）时 readRecord 把解析错误
 *      一路抛到 acquireLock，所有写入永久瘫痪，没有任何回收路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    acquireLock, releaseLock, heartbeatLock, isHeldBy, parseLockRecord,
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
function sleep(ms) {
    return new Promise(resolve => { setTimeout(resolve, ms); });
}
async function exists(path) {
    return stat(path).then(() => true).catch(() => false);
}

test('心跳把 owner.json 挪到旁路名后释放：不再留僵尸锁', async () => {
    const root = await workdir('dsh-fix4-beat-aside-');
    try {
        const lockDir = join(root, '.lock');
        const holder = record('holder-A');
        assert.equal((await acquireLock(lockDir, holder, NOW, TTL)).ok, true);
        // 模拟心跳「rename 已完成、写回还没发生」：owner.json 只在旁路名里。
        await rename(join(lockDir, 'owner.json'), join(lockDir, 'owner.beat.11111111-2222-3333-4444-555555555555'));

        assert.equal(await releaseLock(lockDir, holder.runId), true, '旁路里的 owner 必须能被认出并释放');
        await assert.rejects(() => stat(lockDir), /ENOENT/, '锁目录必须被清掉');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('心跳在释放重试窗口内写回 owner.json：释放仍然成功', async () => {
    const root = await workdir('dsh-fix4-beat-late-');
    try {
        const lockDir = join(root, '.lock');
        const holder = record('holder-A');
        assert.equal((await acquireLock(lockDir, holder, NOW, TTL)).ok, true);
        const aside = join(lockDir, 'owner.beat.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
        await rename(join(lockDir, 'owner.json'), aside);
        // 12ms 后写回：落在 releaseLock 的 5ms×10 重试窗口里。
        const timer = setTimeout(() => {
            void rename(aside, join(lockDir, 'owner.json')).catch(() => undefined);
        }, 12);

        try {
            assert.equal(await releaseLock(lockDir, holder.runId), true);
        }
        finally {
            clearTimeout(timer);
        }
        await assert.rejects(() => stat(lockDir), /ENOENT/, '迟到的写回不能把锁留下');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('别人正持有（且正在心跳）时释放：返回 false 且不删别人的锁', async () => {
    const root = await workdir('dsh-fix4-other-');
    try {
        const lockDir = join(root, '.lock');
        const other = record('holder-B');
        assert.equal((await acquireLock(lockDir, other, NOW, TTL)).ok, true);
        const aside = join(lockDir, 'owner.beat.99999999-8888-7777-6666-555555555555');
        await rename(join(lockDir, 'owner.json'), aside);

        assert.equal(await releaseLock(lockDir, 'holder-A'), false, '不同 runId 不得释放');
        assert.equal(await isHeldBy(lockDir, 'holder-B'), true, '别人的锁必须完好');
        assert.equal(await exists(lockDir), true);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('心跳与释放真并发：反复竞争后不留僵尸锁', async () => {
    const root = await workdir('dsh-fix4-race-');
    try {
        for (let round = 0; round < 40; round += 1) {
            const lockDir = join(root, `.lock-${round}`);
            const holder = record(`holder-${round}`);
            assert.equal((await acquireLock(lockDir, holder, NOW, TTL)).ok, true);
            // 心跳与释放同时发生：releaseLock 必须总能清掉目录。
            const [, released] = await Promise.all([
                heartbeatLock(lockDir, holder.runId, '2026-12-07T10:00:30.000Z'),
                releaseLock(lockDir, holder.runId),
            ]);
            assert.equal(released, true, `第 ${round} 轮释放必须成功`);
            assert.equal(await exists(lockDir), false, `第 ${round} 轮不能留下僵尸锁`);
        }
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('torn JSON 的 owner.json 不再永久锁死，且被隔离', async () => {
    const root = await workdir('dsh-fix4-corrupt-torn-');
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, 'owner.json'), '{"runId":"old","pid":12', 'utf8');
        // 目录 mtime 拨到 24 小时前：损坏锁必须能被回收。
        const old = new Date(Date.parse(NOW) - 24 * 3_600_000);
        await utimes(lockDir, old, old);

        const result = await acquireLock(lockDir, record('holder-A'), NOW, TTL);
        assert.equal(result.ok, true, '损坏记录必须自愈，写入不能永久失败');
        const owner = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
        assert.equal(owner.runId, 'holder-A');
        assert.deepEqual((await readdir(lockDir)).sort(), ['owner.json'], '隔离用的损坏副本必须被清掉');
        assert.ok(warnings.some(line => line.includes('[dsh-memory][lock]')), '损坏必须打一条可读日志');
    }
    finally {
        console.warn = originalWarn;
        await rm(root, { recursive: true, force: true });
    }
});

test('字段不符（多字段 / 字段改名）的 owner.json 同样自愈', async () => {
    const root = await workdir('dsh-fix4-corrupt-fields-');
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
        const cases = [
            JSON.stringify({ runId: 'old', pid: 1, acquiredAt: NOW, heartbeatAt: NOW, extra: 'x' }),
            JSON.stringify({ run_id: 'old', pid: 1, acquiredAt: NOW, heartbeatAt: NOW }),
            JSON.stringify({ runId: 'old', pid: 1, acquiredAt: NOW }),
        ];
        for (let index = 0; index < cases.length; index += 1) {
            const lockDir = join(root, `.lock-${index}`);
            await mkdir(lockDir, { recursive: true });
            await writeFile(join(lockDir, 'owner.json'), cases[index], 'utf8');
            const old = new Date(Date.parse(NOW) - 24 * 3_600_000);
            await utimes(lockDir, old, old);
            const result = await acquireLock(lockDir, record(`holder-${index}`), NOW, TTL);
            assert.equal(result.ok, true, `第 ${index} 种损坏必须自愈`);
            assert.equal((await readdir(lockDir)).sort().join(','), 'owner.json');
        }
    }
    finally {
        console.warn = originalWarn;
        await rm(root, { recursive: true, force: true });
    }
});

test('新写下的损坏锁：先隔离，等 TTL 过去后回收（不会立刻抢别人的）', async () => {
    const root = await workdir('dsh-fix4-corrupt-fresh-');
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, 'owner.json'), 'not json at all', 'utf8');

        const first = await acquireLock(lockDir, record('holder-A'), new Date().toISOString(), TTL);
        assert.equal(first.ok, false, '刚损坏、还没过 TTL 的锁不能抢');
        const entries = await readdir(lockDir);
        assert.ok(entries.some(name => name.startsWith('owner.corrupt-')), '损坏记录必须被隔离到旁路名');
        assert.equal(entries.includes('owner.json'), false);

        // 隔离保留了目录 mtime；把时间推过 TTL 后必须能回收。
        const old = new Date(Date.now() - 5 * 60_000);
        await utimes(lockDir, old, old);
        const second = await acquireLock(lockDir, record('holder-A'), new Date().toISOString(), TTL);
        assert.equal(second.ok, true, '过了 TTL 的损坏锁必须能回收');
        assert.deepEqual((await readdir(lockDir)).sort(), ['owner.json']);
    }
    finally {
        console.warn = originalWarn;
        await rm(root, { recursive: true, force: true });
    }
});

test('parseLockRecord 本身仍然严格（只在 readRecord 兜损坏）', () => {
    assert.throws(() => parseLockRecord('{"runId":'), /不是合法 JSON/);
    assert.throws(() => parseLockRecord('{"run_id":"x"}'), /字段不符合契约/);
    assert.throws(() => parseLockRecord(JSON.stringify({ runId: 'x', pid: 1, acquiredAt: NOW, heartbeatAt: NOW, extra: 1 })), /字段不符合契约/);
    assert.equal(parseLockRecord(JSON.stringify(record('ok'))).runId, 'ok');
});

test('损坏记录不会让 releaseLock 卡住', async () => {
    const root = await workdir('dsh-fix4-corrupt-release-');
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, 'owner.json'), '{"runId":', 'utf8');
        assert.equal(await releaseLock(lockDir, 'holder-A'), true, '无法解析的锁必须能被清理');
        await assert.rejects(() => stat(lockDir), /ENOENT/);
    }
    finally {
        console.warn = originalWarn;
        await rm(root, { recursive: true, force: true });
    }
});

test('损坏的锁记录不再让 memory_remember 永久失败（真实写入路径）', async () => {
    const root = await workdir('dsh-fix4-remember-');
    const originalWarn = console.warn;
    console.warn = () => undefined;
    try {
        const lockDir = join(root, '.lock');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, 'owner.json'), '{"runId":"old","pid":', 'utf8');
        const old = new Date(Date.parse(NOW) - 24 * 3_600_000);
        await utimes(lockDir, old, old);

        const outcome = await rememberCandidate(root, {
            key: '主题', value: '一条正常的记忆正文', reason: '', tags: ['a', 'b', 'c'],
            confidence: '中', pin: false, event_at: null,
        }, { now: NOW, runId: 'r1', config: resolveConfig() });
        assert.equal(outcome.kind, 'created', '损坏的锁记录必须自愈，写入成功');
    }
    finally {
        console.warn = originalWarn;
        await rm(root, { recursive: true, force: true });
    }
});

test('短重试不会把释放拖长（50ms 量级）', async () => {
    const root = await workdir('dsh-fix4-fast-');
    try {
        const lockDir = join(root, '.lock');
        const holder = record('holder-A');
        assert.equal((await acquireLock(lockDir, holder, NOW, TTL)).ok, true);
        const started = Date.now();
        assert.equal(await releaseLock(lockDir, holder.runId), true);
        assert.ok(Date.now() - started < 200, '正常释放不能被重试拖慢');
        await sleep(1);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});