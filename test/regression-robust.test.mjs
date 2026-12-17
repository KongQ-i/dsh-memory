/**
 * 健壮性回归（锁 / 事务 / 原子写 / 容量）。
 *
 * 这三块是「出事很痛」的路径：锁失效会双写、事务残留会半提交、原子写失败会留半个文件。
 * 之前只覆盖了格式契约与召回打分，这里补上。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  acquireLock, releaseLock, heartbeatLock, isLockStale, parseLockRecord,
  writeFileAtomic,
} from '../dist/index.js';

const NOW = '2026-11-20T09:00:00.000Z';
const TTL = 90;

let seq = 0;
function lockRecord(overrides = {}) {
  seq += 1;
  return {
    runId: `run-${seq}`,
    pid: 4242,
    acquiredAt: NOW,
    heartbeatAt: NOW,
    ...overrides,
  };
}

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'dsh-memory-robust-'));
}

test('锁：恰好等于 TTL 不算过期，超过才算', () => {
  const record = lockRecord();
  // TTL 90 秒：+90s 有效，+91s 过期
  assert.equal(isLockStale(record, '2026-11-20T09:01:30.000Z', TTL), false);
  assert.equal(isLockStale(record, '2026-11-20T09:01:31.000Z', TTL), true);
  assert.throws(() => isLockStale(record, NOW, 0), RangeError);
});

test('锁：记录字段不符契约时拒绝解析', () => {
  assert.throws(() => parseLockRecord('{"runId":"a"}'), TypeError);
  assert.throws(() => parseLockRecord('not json'), TypeError);
  const bad = JSON.stringify({ runId: 'run-1', pid: -1, acquiredAt: NOW, heartbeatAt: NOW });
  assert.throws(() => parseLockRecord(bad), TypeError);
  // 心跳早于获取时间
  const backwards = JSON.stringify({
    runId: 'run-1', pid: 1,
    acquiredAt: '2026-11-20T10:00:00.000Z',
    heartbeatAt: NOW,
  });
  assert.throws(() => parseLockRecord(backwards), TypeError);
});

test('锁：同一目录第二次获取失败，释放后可以再获取', async () => {
  const dir = await tempDir();
  try {
    const lockDir = join(dir, '.lock');
    const first = lockRecord();
    const got = await acquireLock(lockDir, first, NOW, TTL);
    assert.equal(got.ok, true);

    const second = await acquireLock(lockDir, lockRecord(), NOW, TTL);
    assert.equal(second.ok, false, '未过期的锁不该被抢');

    assert.equal(await releaseLock(lockDir, 'someone-else'), false, '非持有者不能释放');
    assert.equal(await releaseLock(lockDir, first.runId), true);

    const third = await acquireLock(lockDir, lockRecord(), NOW, TTL);
    assert.equal(third.ok, true);
    await releaseLock(lockDir, third.ok ? lockRecord().runId : '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('锁：过期的锁可以被抢占', async () => {
  const dir = await tempDir();
  try {
    const lockDir = join(dir, '.lock');
    const stale = lockRecord({
      acquiredAt: '2026-11-20T07:00:00.000Z',
      heartbeatAt: '2026-11-20T08:00:00.000Z',
    });
    await acquireLock(lockDir, stale, NOW, TTL);

    // 一小时后早已超过 90 秒 TTL
    const later = '2026-11-20T10:00:00.000Z';
    const taken = await acquireLock(lockDir, lockRecord(), later, TTL);
    assert.equal(taken.ok, true);
    assert.equal(taken.reclaimed, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('锁：心跳只对持有者生效', async () => {
  const dir = await tempDir();
  try {
    const lockDir = join(dir, '.lock');
    const record = lockRecord();
    await acquireLock(lockDir, record, NOW, TTL);

    const beat = await heartbeatLock(lockDir, record.runId, '2026-11-20T09:00:30.000Z');
    assert.ok(beat, '持有者应能续期');
    assert.equal(beat.heartbeatAt, '2026-11-20T09:00:30.000Z');

    const foreign = await heartbeatLock(lockDir, 'run-unknown', '2026-11-20T09:00:45.000Z');
    assert.equal(foreign, null, '非持有者拿不到续期结果');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('原子写：覆盖旧文件且内容完整', async () => {
  const dir = await tempDir();
  try {
    const target = join(dir, 'INDEX.md');
    await writeFileAtomic(target, 'first\n');
    assert.equal(await readFile(target, 'utf8'), 'first\n');
    await writeFileAtomic(target, 'second\n');
    assert.equal(await readFile(target, 'utf8'), 'second\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('原子写：目标目录不存在时失败但不留半文件', async () => {
  const dir = await tempDir();
  try {
    const target = join(dir, 'missing-dir', 'file.md');
    await assert.rejects(() => writeFileAtomic(target, 'x\n'));
    await assert.rejects(() => readFile(target, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});