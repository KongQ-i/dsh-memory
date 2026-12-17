/**
 * 评审回归：锁心跳并发 / 非法记录预校验 / 时钟不稳不回退 cursor /
 * 迁移 staging 落位，以及调度器启动恢复持锁。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  acquireLock, heartbeatLock, isHeldBy, parseLockRecord, releaseLock, withArchiveLock,
} from '../dist/storage/lock.js';
import { resolveConfig } from '../dist/config.js';
import { transactionFileStem } from '../dist/core/journal.js';
import { runDueArchives, startArchiveLifecycle } from '../dist/plugin/scheduler.js';
import { readCursorHour } from '../dist/storage/transaction.js';
import { relocateMemory } from '../dist/storage/relocate.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';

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

/** 临时替换 fs/promises 上的方法（ESM 具名导入是 live binding，需要 sync）。 */
async function withPatchedFs(patches, body) {
  const originals = {};
  for (const [name, wrap] of Object.entries(patches)) {
    originals[name] = fs.promises[name];
    fs.promises[name] = wrap(originals[name]);
  }
  syncBuiltinESMExports();
  try {
    return await body();
  }
  finally {
    for (const [name, original] of Object.entries(originals))
      fs.promises[name] = original;
    syncBuiltinESMExports();
  }
}

async function makeLibrary(root) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'INDEX.md'), serializeIndexTable([{
    id: 'm-aaa00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
    lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
    fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '主题', summary: '摘要',
  }]), 'utf8');
  await writeFile(join(root, 'facts.md'), `${serializeBodyLine({
    id: 'm-aaa00000001', key: '主题', value: '摘要', reason: '',
    tags: ['a', 'b', 'c'], eventAt: null, observedAt: NOW, updatedAt: NOW,
  })}\n`, 'utf8');
}

async function stagingLeftovers(dir) {
  return (await readdir(dir)).filter(name => name.startsWith('.dsh-memory-relocate-'));
}

// ---------------------------------------------------------------------------
// 锁心跳
// ---------------------------------------------------------------------------

test('并发的 heartbeatLock 串行执行：同一把锁同时续期全部成功，不出现假 null', async () => {
  const root = await workdir('dsh-review-lock-concurrent-');
  try {
    const lockDir = join(root, '.lock');
    const holder = record('holder-concurrent');
    assert.equal((await acquireLock(lockDir, holder, NOW, TTL)).ok, true);
    for (let round = 0; round < 12; round += 1) {
      const base = Date.parse('2026-12-07T10:01:00.000Z') + round * 1000;
      const beats = await Promise.all(Array.from({ length: 8 }, (_, index) =>
        heartbeatLock(lockDir, holder.runId, new Date(base + index).toISOString())));
      assert.ok(beats.every(beat => beat !== null), `第 ${round} 轮并发心跳不应返回 null`);
      const owner = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
      assert.equal(owner.runId, holder.runId);
      assert.equal(owner.heartbeatAt, new Date(base + 7).toISOString(), '最后一次心跳必须生效');
      assert.deepEqual((await readdir(lockDir)).sort(), ['owner.json'], '旁路文件必须清理干净');
    }
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('慢磁盘下定时心跳等上一次完成再排下一次：不重叠、不误报丢失', async () => {
  const root = await workdir('dsh-review-lock-slow-');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    const lockDir = join(root, '.lock');
    const startedAt = new Date().toISOString();
    const holder = record('holder-slow', { acquiredAt: startedAt, heartbeatAt: startedAt });
    await withPatchedFs({
      readFile: original => async (...args) => {
        await sleep(280);
        return original(...args);
      },
    }, async () => {
      const value = await withArchiveLock(lockDir, holder, {
        now: startedAt, ttlSeconds: TTL, heartbeatSeconds: 0.25,
      }, async (assertHeld) => {
        await sleep(900);
        await assertHeld();
        return 'ok';
      });
      assert.equal(value, 'ok', '慢读盘期间不能被误判为丢锁');
    });
    assert.deepEqual(
      warnings.filter(line => line.includes('[dsh-memory][lock]')),
      [],
      '慢盘不应产生心跳失败/丢锁告警',
    );
    await assert.rejects(() => stat(lockDir), /ENOENT/, '锁必须被释放');
  }
  finally {
    console.warn = originalWarn;
    await rm(root, { recursive: true, force: true });
  }
});

test('心跳真实 I/O 异常会记录日志，并在 assertHeld 中抛出', async () => {
  const root = await workdir('dsh-review-lock-error-');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    const lockDir = join(root, '.lock');
    const startedAt = new Date().toISOString();
    const holder = record('holder-error', { acquiredAt: startedAt, heartbeatAt: startedAt });
    let failedOnce = false;
    await withPatchedFs({
      readFile: original => async (...args) => {
        if (!failedOnce && String(args[0]).endsWith('owner.json')) {
          failedOnce = true;
          const error = new Error('模拟磁盘读失败');
          error.code = 'EIO';
          throw error;
        }
        return original(...args);
      },
    }, async () => {
      await assert.rejects(
        () => withArchiveLock(lockDir, holder, {
          now: startedAt, ttlSeconds: TTL, heartbeatSeconds: 0.25,
        }, async (assertHeld) => {
          await sleep(420);
          await assertHeld();
          return 'must-not-return';
        }),
        /模拟磁盘读失败/,
        '真实心跳异常必须在 assertHeld 中体现',
      );
    });
    assert.ok(
      warnings.some(line => line.includes('[dsh-memory][lock]') && line.includes('模拟磁盘读失败')),
      '真实心跳异常必须记录到日志',
    );
    await assert.rejects(() => stat(lockDir), /ENOENT/, '失败后仍要释放锁');
  }
  finally {
    console.warn = originalWarn;
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// acquireLock 记录校验
// ---------------------------------------------------------------------------

test('acquireLock 写盘前按 parseLockRecord 规则校验：非法记录失败且不写坏 owner', async () => {
  const root = await workdir('dsh-review-lock-invalid-');
  try {
    const badRunIds = ['', 'has space', 'bad/slash', 'line\nbreak', 'x'.repeat(129), '中文', 123, null];
    for (let index = 0; index < badRunIds.length; index += 1) {
      const lockDir = join(root, `.lock-bad-${index}`);
      const result = await acquireLock(lockDir, record(badRunIds[index]), NOW, TTL);
      assert.equal(result.ok, false, `非法 runId=${JSON.stringify(badRunIds[index])} 必须失败`);
      assert.equal(result.reclaimed, false);
      await assert.rejects(() => stat(lockDir), /ENOENT/, '失败不得留下锁目录或坏 owner');
    }
    const badRecords = [
      record('ok', { pid: 0 }),
      record('ok', { pid: 1.5 }),
      record('ok', { heartbeatAt: '2026-12-07T09:59:59.000Z' }),
      { ...record('ok'), extra: 1 },
    ];
    for (let index = 0; index < badRecords.length; index += 1) {
      const lockDir = join(root, `.lock-shape-${index}`);
      const result = await acquireLock(lockDir, badRecords[index], NOW, TTL);
      assert.equal(result.ok, false, `字段不符合契约（第 ${index} 种）必须失败`);
      await assert.rejects(() => stat(lockDir), /ENOENT/);
    }
    // 合法边界（128 字符 + 归档风格的冒号/井号）仍然可写入并被正常解析。
    const validRunId = `2026-12-07T10:00:00.000Z#scheduler_${'a'.repeat(93)}`;
    assert.equal(validRunId.length, 128);
    const validDir = join(root, '.lock-valid');
    const ok = await acquireLock(validDir, record(validRunId), NOW, TTL);
    assert.equal(ok.ok, true);
    assert.equal(parseLockRecord(await readFile(join(validDir, 'owner.json'), 'utf8')).runId, validRunId);
    assert.equal(await isHeldBy(validDir, validRunId), true);
    assert.equal(await releaseLock(validDir, validRunId), true);

    // 已有有效 owner 时，非法记录不能干扰它（不隔离、不清锁、不打损坏告警）。
    const heldDir = join(root, '.lock-held');
    assert.equal((await acquireLock(heldDir, record('holder-A'), NOW, TTL)).ok, true);
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
    try {
      const rejected = await acquireLock(heldDir, record('bad run id'), NOW, TTL);
      assert.equal(rejected.ok, false);
      assert.equal(await isHeldBy(heldDir, 'holder-A'), true);
      assert.deepEqual((await readdir(heldDir)).sort(), ['owner.json']);
      assert.equal(warnings.length, 0, '校验失败不应触发损坏隔离');
    }
    finally {
      console.warn = originalWarn;
    }
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 调度器：时钟回拨 / 不稳定
// ---------------------------------------------------------------------------

test('时钟不稳定且 cursor 位于未来：不自愈回退、不推进，只写告警报告', async () => {
  const root = await workdir('dsh-review-clock-future-');
  try {
    const config = resolveConfig();
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'cursor.json'),
      `${JSON.stringify({ last_hour: '2026-12-07T12:00:00.000Z' })}\n`, 'utf8');

    // 墙钟回拨到 11:00（最后已结束 10:00），cursor 看起来在「未来」。
    const tick = await runDueArchives(root, config, {
      now: '2026-12-07T11:00:01.000Z', clockStable: false,
    });
    assert.equal(tick.stable, false);
    assert.equal(tick.healedCursor, null, '不稳定时不得自愈回退');
    assert.deepEqual(tick.hours, []);
    assert.deepEqual(tick.results, []);
    assert.equal(await readCursorHour(root), '2026-12-07T12:00:00.000Z', 'cursor 必须保持原值');
    const report = await readFile(join(root, 'decay-report.md'), 'utf8');
    assert.match(report, /时钟不稳定/);

    // 时钟恢复到 13:00：cursor 仍是 12:00，旧小时（11/12 点）不得被重跑。
    const recovered = await runDueArchives(root, config, {
      now: '2026-12-07T13:00:01.000Z', clockStable: true,
    });
    assert.equal(recovered.healedCursor, null);
    assert.deepEqual(recovered.hours, [], '时钟恢复后不得重跑已归档的旧小时');
    assert.equal(await readCursorHour(root), '2026-12-07T12:00:00.000Z');

    // 稳定状态下的未来 cursor 仍按原有自愈语义处理。
    await writeFile(join(root, 'cursor.json'),
      `${JSON.stringify({ last_hour: '2026-12-07T12:00:00.000Z' })}\n`, 'utf8');
    const healed = await runDueArchives(root, config, {
      now: '2026-12-07T11:00:01.000Z', clockStable: true,
    });
    assert.equal(healed.healedCursor, '2026-12-07T12:00:00.000Z');
    assert.deepEqual(healed.hours, ['2026-12-07T10:00:00.000Z']);
    assert.equal(await readCursorHour(root), '2026-12-07T10:00:00.000Z');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('时钟不稳定时只写告警报告且不推进，稳定后补跑同一小时', async () => {
  const root = await workdir('dsh-review-clock-run-');
  try {
    const config = resolveConfig();
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'cursor.json'),
      `${JSON.stringify({ last_hour: '2026-12-07T09:00:00.000Z' })}\n`, 'utf8');

    const unstable = await runDueArchives(root, config, {
      now: '2026-12-07T11:00:01.000Z', clockStable: false,
    });
    assert.equal(unstable.stable, false);
    assert.deepEqual(unstable.hours, ['2026-12-07T10:00:00.000Z']);
    assert.equal(unstable.results.length, 1);
    assert.equal(unstable.results[0].written, 1, '不稳定时只写告警报告');
    assert.equal(await readCursorHour(root), '2026-12-07T09:00:00.000Z', '不稳定时不得推进 cursor');
    assert.ok((await readFile(join(root, 'decay-report.md'), 'utf8')).trim().length > 0);

    const stable = await runDueArchives(root, config, {
      now: '2026-12-07T11:00:01.000Z', clockStable: true,
    });
    assert.deepEqual(stable.hours, ['2026-12-07T10:00:00.000Z']);
    assert.equal(await readCursorHour(root), '2026-12-07T10:00:00.000Z', '稳定后补跑并推进');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('startArchiveLifecycle 在归档锁内恢复事务并返回可等待 Promise', async () => {
  const base = await workdir('dsh-review-lifecycle-');
  try {
    const root = join(base, 'vault');
    await mkdir(root, { recursive: true });
    const config = resolveConfig();
    const hour = '2026-12-07T10:00:00.000Z';
    const stem = transactionFileStem(hour, '1');
    const logs = [];
    const disposers = [];
    const ctx = {
      effect(fn) {
        const dispose = fn();
        if (typeof dispose === 'function')
          disposers.push(dispose);
        return dispose;
      },
    };
    const log = { error(message, data) { logs.push({ message, data }); } };
    try {
      await mkdir(join(root, '.txn'), { recursive: true });
      await writeFile(join(root, '.txn', `${stem}.done`), '{}\n');
      const pending = startArchiveLifecycle(ctx, root, config, {
        now: '2026-12-07T11:00:01.000Z', clockStable: true, log,
      });
      assert.ok(pending && typeof pending.then === 'function', '必须返回可等待的 Promise');
      await pending;
      assert.equal(await readCursorHour(root), hour, '恢复（推进 cursor）应在 Promise resolve 前完成');
      assert.deepEqual(await readdir(join(root, '.txn')), []);
      await assert.rejects(() => stat(join(root, '.lock')), /ENOENT/, '恢复完成后锁必须释放');
      await sleep(30);

      // 锁被别的持有者占用时：恢复不执行、失败写日志、Promise 仍然 resolve。
      await mkdir(join(root, '.txn'), { recursive: true });
      await writeFile(join(root, '.txn', `${stem}.done`), '{}\n');
      const lockDir = join(root, '.lock');
      const lockNow = new Date().toISOString();
      const other = record('other-holder', { acquiredAt: lockNow, heartbeatAt: lockNow });
      assert.equal((await acquireLock(lockDir, other, lockNow, TTL)).ok, true);
      const blocked = startArchiveLifecycle(ctx, root, config, {
        now: lockNow, clockStable: true, log,
      });
      await blocked;
      assert.ok(
        logs.some(entry => entry.message === '事务恢复失败'
          && String(entry.data?.message ?? '').includes('归档锁')),
        `恢复失败必须留痕：${JSON.stringify(logs)}`,
      );
      assert.ok((await readdir(join(root, '.txn'))).includes(`${stem}.done`), '没拿到锁不得执行恢复');
      await sleep(30);
      await releaseLock(lockDir, other.runId);
    }
    finally {
      for (const dispose of disposers)
        dispose();
    }
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// relocateMemory：TOCTOU / staging
// ---------------------------------------------------------------------------

test('迁移 staging：已有空目录与不存在目标都能落位，不留 staging', async () => {
  const base = await workdir('dsh-review-relocate-ok-');
  try {
    const root = join(base, 'vault');
    await makeLibrary(root);
    const config = resolveConfig({ allowed_relocate_roots: [base] });

    const emptyTarget = join(base, 'empty-target');
    await mkdir(emptyTarget);
    const first = await relocateMemory({
      root, target: emptyTarget, config, now: NOW, runId: 'reloc-empty',
    });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    assert.ok((await readdir(emptyTarget)).includes('INDEX.md'));
    assert.deepEqual(await stagingLeftovers(base), []);

    const nested = join(base, 'nested', 'deep', 'target');
    const second = await relocateMemory({
      root, target: nested, config, now: NOW, runId: 'reloc-nested',
    });
    assert.equal(second.ok, true, JSON.stringify(second.problems));
    assert.equal(await readFile(join(nested, 'INDEX.md'), 'utf8'),
      await readFile(join(root, 'INDEX.md'), 'utf8'));
    assert.ok((await readdir(root)).includes('INDEX.md'), '原目录保留作为备份');
    assert.deepEqual(await stagingLeftovers(join(base, 'nested', 'deep')), []);
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('迁移取锁后重新判空：取锁窗口写入的文件不被覆盖也不被清理', async () => {
  const base = await workdir('dsh-review-relocate-lock-race-');
  try {
    const root = join(base, 'vault');
    await makeLibrary(root);
    const target = join(base, 'target');
    await mkdir(target);
    const config = resolveConfig({ allowed_relocate_roots: [base] });
    let injected = false;
    await withPatchedFs({
      mkdir: original => async (path, options) => {
        const result = await original(path, options);
        if (!injected && String(path).endsWith('.lock')) {
          injected = true;
          await original(target, { recursive: true });
          await writeFile(join(target, 'late.txt'), '取锁窗口里写入', 'utf8');
        }
        return result;
      },
    }, async () => {
      const result = await relocateMemory({
        root, target, config, now: NOW, runId: 'reloc-lock-race',
      });
      assert.equal(result.ok, false, '取锁后目标非空必须失败');
      assert.ok(result.problems.some(problem => problem.includes('非空')), JSON.stringify(result.problems));
    });
    assert.equal(injected, true);
    assert.deepEqual(await readdir(target), ['late.txt'], '目标里别人的文件必须原样保留');
    assert.equal(await readFile(join(target, 'late.txt'), 'utf8'), '取锁窗口里写入');
    assert.deepEqual(await stagingLeftovers(base), []);
    assert.equal((await readdir(root)).includes('INDEX.md'), true);
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('迁移复制期间目标变为非空：失败只清理 staging，不删目标新文件', async () => {
  const base = await workdir('dsh-review-relocate-race-');
  try {
    const root = join(base, 'vault');
    await makeLibrary(root);
    const target = join(base, 'target');
    const config = resolveConfig({ allowed_relocate_roots: [base] });
    await withPatchedFs({
      cp: original => async (source, destination, options) => {
        const result = await original(source, destination, options);
        await mkdir(target, { recursive: true });
        await writeFile(join(target, 'intruder.txt'), '别人新建的文件', 'utf8');
        return result;
      },
    }, async () => {
      const result = await relocateMemory({
        root, target, config, now: NOW, runId: 'reloc-race',
      });
      assert.equal(result.ok, false);
      assert.ok(result.problems.some(problem => problem.includes('非空')), JSON.stringify(result.problems));
    });
    assert.deepEqual(await readdir(target), ['intruder.txt'], '绝不能 rm -rf 目标');
    assert.equal(await readFile(join(target, 'intruder.txt'), 'utf8'), '别人新建的文件');
    assert.deepEqual(await stagingLeftovers(base), [], '只清理自己的 staging');
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('迁移复制中断：只清理 staging，目标里后来出现的文件保持完好', async () => {
  const base = await workdir('dsh-review-relocate-fail-');
  try {
    const root = join(base, 'vault');
    await makeLibrary(root);
    const target = join(base, 'target');
    const config = resolveConfig({ allowed_relocate_roots: [base] });
    await withPatchedFs({
      cp: original => async (source, destination, options) => {
        await original(source, destination, options);
        await mkdir(target, { recursive: true });
        await writeFile(join(target, 'mine.txt'), '别人的数据', 'utf8');
        throw new Error('模拟磁盘写满');
      },
    }, async () => {
      await assert.rejects(
        () => relocateMemory({ root, target, config, now: NOW, runId: 'reloc-fail' }),
        /复制中断/,
      );
    });
    assert.deepEqual(await readdir(target), ['mine.txt'], '失败时绝不能删掉目标里别人的文件');
    assert.equal(await readFile(join(target, 'mine.txt'), 'utf8'), '别人的数据');
    assert.deepEqual(await stagingLeftovers(base), [], '自己创建的 staging 必须被清理');
    assert.ok((await readdir(root)).includes('INDEX.md'), '原目录未被改动');
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});
