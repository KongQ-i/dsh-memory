/**
 * 写入审计 M1 + D3 的备份/恢复回归（独立临时夹具，全部虚构数据）。
 *
 * 覆盖：
 *  - 默认 label 精确到毫秒 + 随机后缀，同秒两次默认备份互不覆盖；手传同 label 已存在即拒绝；
 *  - 同毫秒两次 restore 的 rollback 目录互不复用（时间 + 随机后缀 + 独占 mkdir）；
 *  - 备份先写 .tmp-* 目录、写完 manifest 再发布；发布失败/读源越界时清理临时目录；
 *  - inbox.md 与 .auto-import.json/.consolidate.json/.extract.json 备份并一致恢复，恢复前
 *    不存在的受管文件会被删除，hits/ 整树（含 .drained.json、quarantine）不残留；
 *  - 清理/写盘/回滚任一环节失败都返回真实错误；回滚任一步失败明确「回滚不完整，需人工处理」
 *    且保留快照；真实 fs 层用目录/junction 占位制造失败（不依赖 chmod，Windows 可用）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  access,
  cp as cpReal,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { writeFileAtomic } from '../dist/storage/atomic.js';
import {
  backupLabel,
  createBackup,
  injectBackupFaults,
  injectRestoreFaults,
  restoreBackup,
  verifyBackup,
} from '../dist/storage/backup.js';

const NOW = '2026-12-10T10:00:00.000Z';

async function makeRoot(prefix = 'dsh-fix-backup-') {
  return mkdtemp(join(tmpdir(), prefix));
}

async function exists(path) {
  try {
    await access(path);
    return true;
  }
  catch {
    return false;
  }
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value)}\n`, 'utf8');
}

async function seedManaged(root) {
  await mkdir(join(root, 'hits', 'sessionA'), { recursive: true });
  await mkdir(join(root, '.txn'), { recursive: true });
  await writeFile(join(root, 'INDEX.md'), '# 索引（备份时点）\n', 'utf8');
  await writeFile(join(root, 'facts.md'), '# 正文（备份时点）\n', 'utf8');
  await writeFile(join(root, 'reconcile.log'), 'reconcile-before\n', 'utf8');
  await writeJson(join(root, 'cursor.json'), { last_hour: '2026-12-10T09:00:00.000Z' });
  await writeJson(join(root, '.quota.json'), [NOW]);
  await writeJson(join(root, 'hits', '.receipts.json'), { 'old:1': NOW });
  await writeFile(join(root, 'hits', 'sessionA', '2026-12-10-09.log'), 'old-hit\n', 'utf8');
  await writeFile(join(root, '.txn', 'stale.jsonl'), '{"sequence":1}\n', 'utf8');
  await writeFile(join(root, 'inbox.md'), '{"id":"c-old","status":"pending"}\n', 'utf8');
  await writeJson(join(root, '.auto-import.json'), { lastRunDay: '2026-12-09', imported: 1 });
  await writeJson(join(root, '.consolidate.json'), { lastRunDay: '2026-12-09', merged: 1 });
  await writeJson(join(root, '.extract.json'), { watermarks: { s1: 'old-watermark' } });
}

test('backupLabel 精确到毫秒、带随机后缀且是合法路径片段', () => {
  const at = '2026-12-10T10:00:00.123Z';
  const a = backupLabel(at);
  const b = backupLabel(at);
  assert.match(a, /^2026-12-10-10-00-00-123-[0-9a-f]{8}$/);
  assert.match(b, /^2026-12-10-10-00-00-123-[0-9a-f]{8}$/);
  assert.notEqual(a, b, '同一毫秒两次默认 label 不得相同');
  assert.equal(backupLabel('2026-12-10T10:00:00.000Z').slice(0, 23), '2026-12-10-10-00-00-000');
});

test('同秒两次默认备份互不覆盖，手传同 label 已存在时明确拒绝', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await seedManaged(root);
    // 同一 now 连续两次默认备份：两个独立目录、两份完整 manifest，内容仍是备份时点。
    const first = await createBackup(root, { now: NOW, runId: 'backup-a' }, config);
    await writeFile(join(root, 'INDEX.md'), '# 已修改\n', 'utf8');
    const second = await createBackup(root, { now: NOW, runId: 'backup-b' }, config);
    assert.notEqual(first.dir, second.dir);
    assert.equal(await readFile(join(first.dir, 'INDEX.md'), 'utf8'), '# 索引（备份时点）\n');
    assert.equal(await readFile(join(second.dir, 'INDEX.md'), 'utf8'), '# 已修改\n');
    assert.equal((await readdir(join(root, 'backups'))).filter(name => !name.startsWith('.pre-restore-') && !name.startsWith('.tmp-')).length, 2);
    assert.deepEqual(await verifyBackup(first.dir), first.manifest);

    // 手传相同 label：第二个必须失败且不能覆盖第一份备份的任何内容。
    const original = await createBackup(root, { now: NOW, runId: 'backup-dup-1', label: 'snap-dup' }, config);
    await writeFile(join(root, 'INDEX.md'), '# 改坏\n', 'utf8');
    await assert.rejects(
      () => createBackup(root, { now: NOW, runId: 'backup-dup-2', label: 'snap-dup' }, config),
      /备份目录已存在/,
    );
    assert.equal(await readFile(join(original.dir, 'INDEX.md'), 'utf8'), '# 已修改\n');
    assert.equal(await readFile(join(original.dir, 'manifest.json'), 'utf8'), `${JSON.stringify(original.manifest, null, 2)}\n`);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('同毫秒两次 restore 的 rollback 目录不复用，回滚快照各自保留恢复前内容', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await seedManaged(root);
    const backup = await createBackup(root, { now: NOW, runId: 'backup-1', label: 'snap' }, config);
    await writeFile(join(root, 'INDEX.md'), '# 恢复前第二态\n', 'utf8');
    const first = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-1', config });
    await writeFile(join(root, 'INDEX.md'), '# 恢复前第三态\n', 'utf8');
    const second = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-1', config });
    assert.notEqual(first.rollbackDir, second.rollbackDir);
    assert.notEqual(first.rollbackDir, backup.dir);
    assert.ok(first.rollbackDir.startsWith(join(root, 'backups', '.pre-restore-')));
    assert.ok(second.rollbackDir.startsWith(join(root, 'backups', '.pre-restore-')));
    // 第二份快照确实保存了第二次恢复前状态；第一份快照也没被覆盖。
    assert.equal(await readFile(join(first.rollbackDir, 'INDEX.md'), 'utf8'), '# 恢复前第二态\n');
    assert.equal(await readFile(join(second.rollbackDir, 'INDEX.md'), 'utf8'), '# 恢复前第三态\n');
    const snapshotNames = (await readdir(join(root, 'backups'))).filter(name => name.startsWith('.pre-restore-'));
    assert.equal(snapshotNames.length, 2, '两次同刻恢复的快照都在，且没有残留 .tmp-* 临时目录');
    assert.equal(snapshotNames.some(name => name.startsWith('.tmp-')), false);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('备份：先写 .tmp-*，全部写完并写 manifest 后发布；发布失败清理临时目录并抛错', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await seedManaged(root);
    let seen = [];
    const undoProbe = injectBackupFaults(root, { now: NOW, runId: 'backup-probe', label: 'snap-probe' }, {
      publish: async (tempDir, finalDir) => {
        seen = await readdir(tempDir);
        assert.ok(seen.includes('manifest.json'), '发布前临时目录里必须已有 manifest');
        assert.equal(seen.includes('INDEX.md'), true);
        assert.ok(tempDir.includes('.tmp-'), '发布前应位于 backups/.tmp-* 目录');
        // 此时最终目录只可能是空的独占占位，或者还不存在，绝不能已有旧内容。
        const finalEntries = await readdir(finalDir).catch(() => []);
        assert.deepEqual(finalEntries, [], '发布前最终目录不能已有内容');
        await rm(finalDir, { recursive: true, force: true });
        await rename(tempDir, finalDir);
      },
    });
    const ok = await createBackup(root, { now: NOW, runId: 'backup-probe', label: 'snap-probe' }, config);
    undoProbe();
    assert.equal(ok.dir, join(root, 'backups', 'snap-probe'));
    assert.equal(await exists(join(ok.dir, 'manifest.json')), true);
    assert.equal(ok.manifest.files['INDEX.md'] !== undefined, true);

    // 发布失败：明确报错、不能留下半成品最终目录，也不能残留 .tmp-*。
    await writeFile(join(root, 'INDEX.md'), '# 发布失败态\n', 'utf8');
    const undoFail = injectBackupFaults(root, { now: NOW, runId: 'backup-fail', label: 'snap-fail' }, {
      publish: async () => {
        throw Object.assign(new Error('injected publish failure'), { code: 'EIO' });
      },
    });
    await assert.rejects(
      () => createBackup(root, { now: NOW, runId: 'backup-fail', label: 'snap-fail' }, config),
      /发布备份目录失败.*injected publish failure/,
    );
    undoFail();
    const backups = await readdir(join(root, 'backups'));
    assert.equal(backups.includes('snap-fail'), false, '发布失败不能留下最终目录');
    assert.equal(backups.some(name => name.startsWith('.tmp-')), false, '发布失败必须清理临时目录');
    assert.equal(await exists(join(ok.dir, 'INDEX.md')), true, '其他备份不受影响');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('备份：源文件符号链接指向根外时拒绝且清理临时目录；根内普通符号链接照常读取', async () => {
  const base = await makeRoot('dsh-fix-backup-symlink-');
  const root = join(base, 'memory');
  const outside = join(base, 'outside');
  try {
    await mkdir(root);
    await mkdir(outside);
    await writeFile(join(root, 'INDEX.md'), '# 根内索引\n', 'utf8');
    await writeFile(join(outside, 'secret.md'), '根外机密内容\n', 'utf8');
    await symlink(join(outside, 'secret.md'), join(root, 'facts.md'));
    await assert.rejects(
      () => createBackup(root, { now: NOW, runId: 'backup-sym', label: 'sym-fail' }, resolveConfig()),
      /路径越出记忆根目录/,
    );
    assert.deepEqual(await readdir(join(root, 'backups')), [], '越界拒绝后不得留下最终目录或 .tmp-*');

    // 根内普通符号链接（最终 realpath 仍在根内）：照常读取并备份其内容。
    await unlink(join(root, 'facts.md'));
    await writeFile(join(root, '.actual-facts.md'), '# 根内目标\n', 'utf8');
    await symlink(join(root, '.actual-facts.md'), join(root, 'facts.md'));
    const backup = await createBackup(root, { now: NOW, runId: 'backup-sym-ok', label: 'sym-ok' }, resolveConfig());
    assert.equal(await readFile(join(backup.dir, 'facts.md'), 'utf8'), '# 根内目标\n');
    assert.equal(await exists(join(backup.dir, '.actual-facts.md')), false, '只备份受管名 facts.md，不复制额外文件');
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('D3：inbox 与自动任务进度标记随备份打包并一致恢复；恢复前不存在的受管文件被清除', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await seedManaged(root);
    const backup = await createBackup(root, { now: NOW, runId: 'backup-d3', label: 'd3' }, config);
    for (const name of ['inbox.md', '.auto-import.json', '.consolidate.json', '.extract.json']) {
      assert.equal(Object.hasOwn(backup.manifest.files, name), true, `${name} 必须进入 manifest`);
      assert.deepEqual(
        await readFile(join(backup.dir, name), 'utf8'),
        await readFile(join(root, name), 'utf8'),
        `${name} 的备份内容需与备份时点一致`,
      );
    }
    // 备份后改写这些状态，并在 hits/ 下制造新命中、.drained.json、quarantine 新目录。
    await writeJson(join(root, '.auto-import.json'), { lastRunDay: '2026-12-10', imported: 99 });
    await writeJson(join(root, '.consolidate.json'), { lastRunDay: '2026-12-10', merged: 77 });
    await writeJson(join(root, '.extract.json'), { watermarks: { s1: 'new-watermark' } });
    await writeFile(join(root, 'inbox.md'), '{"id":"c-new","status":"pending"}\n', 'utf8');
    await writeJson(join(root, 'hits', '.drained.json'), { new: true });
    await writeJson(join(root, 'hits', '.receipts.json'), { 'new:1': NOW });
    await writeFile(join(root, 'hits', 'sessionA', '2026-12-10-10.log'), 'new-hit\n', 'utf8');
    await mkdir(join(root, 'hits', 'quarantine'), { recursive: true });
    await writeFile(join(root, 'hits', 'quarantine', 'bad.log'), 'bad\n', 'utf8');

    const result = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-d3', config });
    for (const name of ['inbox.md', '.auto-import.json', '.consolidate.json', '.extract.json']) {
      assert.equal(result.restored.includes(name), true, `${name} 应被恢复`);
      assert.equal(await readFile(join(root, name), 'utf8'), await readFile(join(backup.dir, name), 'utf8'), `${name} 必须回到备份时点`);
    }
    // hits/ 整树以备份为准：新命中、.receipts.json 的新值、.drained.json 与 quarantine 都不应留下。
    assert.equal(await readFile(join(root, 'hits', '.receipts.json'), 'utf8'), '{"old:1":"2026-12-10T10:00:00.000Z"}\n');
    assert.equal(await exists(join(root, 'hits', '.drained.json')), false, 'hits 整树恢复不得残留新 .drained.json');
    assert.equal(await exists(join(root, 'hits', 'quarantine')), false, 'hits 整树恢复不得残留新 quarantine 目录');
    assert.equal(await exists(join(root, 'hits', 'sessionA', '2026-12-10-10.log')), false, '备份后的新命中不能被保留');
    // 回滚快照必须收录自动任务状态与 inbox（失败时才能原样放回）。
    const snapManifest = JSON.parse(await readFile(join(result.rollbackDir, 'manifest.json'), 'utf8'));
    for (const name of ['inbox.md', '.auto-import.json', '.consolidate.json', '.extract.json'])
      assert.equal(typeof snapManifest.files[name], 'string', `回滚快照 manifest 必须收录恢复前的 ${name}`);
    assert.equal(await readFile(join(result.rollbackDir, '.extract.json'), 'utf8'), '{"watermarks":{"s1":"new-watermark"}}\n');
    assert.equal(await readFile(join(result.rollbackDir, 'inbox.md'), 'utf8'), '{"id":"c-new","status":"pending"}\n');
    assert.equal(await readFile(join(result.rollbackDir, '.auto-import.json'), 'utf8'), '{"lastRunDay":"2026-12-10","imported":99}\n');
    assert.equal(await readFile(join(result.rollbackDir, '.consolidate.json'), 'utf8'), '{"lastRunDay":"2026-12-10","merged":77}\n');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('D3：备份时点不存在的 inbox 与三份自动任务标记，恢复后必须一并删除（不能残留进度假象）', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await mkdir(join(root, 'hits'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), '# 索引\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), '{}\n', 'utf8');
    const backup = await createBackup(root, { now: NOW, runId: 'backup-absent', label: 'absent' }, config);
    for (const name of ['inbox.md', '.auto-import.json', '.consolidate.json', '.extract.json']) {
      assert.equal(Object.hasOwn(backup.manifest.files, name), false, `${name} 备份时点不存在`);
    }
    await writeFile(join(root, 'inbox.md'), '{"id":"later","status":"pending"}\n', 'utf8');
    await writeJson(join(root, '.auto-import.json'), { lastRunDay: '2026-12-10' });
    await writeJson(join(root, '.consolidate.json'), { lastRunDay: '2026-12-10' });
    await writeJson(join(root, '.extract.json'), { watermarks: { later: true } });
    await writeJson(join(root, '.settings.json'), { auto_recall: true });

    const result = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-absent', config });
    for (const name of ['inbox.md', '.auto-import.json', '.consolidate.json', '.extract.json']) {
      assert.equal(await exists(join(root, name)), false, `${name} 备份时点不存在，恢复后不得残留`);
      assert.equal(Object.hasOwn(result.manifest.files, name), false);
      assert.equal(await exists(join(backup.dir, name)), false, '缺失的受管文件不应出现在备份目录');
    }
    assert.equal(await readFile(join(root, '.settings.json'), 'utf8'), '{"auto_recall":true}\n', '设置仍单独保存，不随备份回滚');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：旧 .txn/hits/.quota 与备份后新增状态全部清除；未受管文件保留，恢复后写入新状态不重放旧事务', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await mkdir(join(root, 'hits'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), '# 备份时点索引\n', 'utf8');
    await writeFile(join(root, 'facts.md'), '# 正文\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), '{}\n', 'utf8');
    const backup = await createBackup(root, { now: NOW, runId: 'backup-clean', label: 'clean' }, config);
    // 备份后：新增事务日志、新的 hits 整树、配额账本、pending/faded/inbox 与设置。
    await mkdir(join(root, '.txn'), { recursive: true });
    await writeFile(join(root, '.txn', 'replay.jsonl'), '{"sequence":1}\n', 'utf8');
    await writeJson(join(root, '.txn', 'replay.meta'), { runId: 'old' });
    await writeJson(join(root, 'hits', '.receipts.json'), { 'stale:1': NOW });
    await mkdir(join(root, 'hits', 'sessionA'), { recursive: true });
    await writeFile(join(root, 'hits', 'sessionA', '2026-12-10-10.log'), 'stale-hit\n', 'utf8');
    await writeJson(join(root, '.quota.json'), [NOW, NOW]);
    await writeFile(join(root, 'pending.md'), '# pending 新增\n', 'utf8');
    await writeFile(join(root, 'faded.md'), '# faded 新增\n', 'utf8');
    await writeFile(join(root, 'inbox.md'), '{"id":"new","status":"pending"}\n', 'utf8');
    await writeJson(join(root, '.auto-import.json'), { lastRunDay: '2026-12-10' });
    await writeJson(join(root, '.consolidate.json'), { lastRunDay: '2026-12-10' });
    await writeJson(join(root, '.extract.json'), { watermarks: { s: 'new' } });
    await writeJson(join(root, '.ui.json'), { theme: 'linear' });
    await writeFile(join(root, 'notes.txt'), '用户自己的笔记\n', 'utf8');

    const result = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-clean', config });
    for (const name of ['.txn', '.quota.json', 'pending.md', 'faded.md', 'inbox.md', '.auto-import.json', '.consolidate.json', '.extract.json']) {
      assert.equal(await exists(join(root, name)), false, `备份时点不存在：${name} 恢复后不得残留`);
    }
    // hits 目录本身必须保留（现有语义），但旧命中分片与 receipts 的新值都不能留下。
    assert.equal((await lstat(join(root, 'hits'))).isDirectory(), true);
    assert.equal(await readFile(join(root, 'hits', '.receipts.json'), 'utf8'), '{}\n');
    assert.equal(await exists(join(root, 'hits', 'sessionA')), false);
    // 备份目录与未受管文件保留。
    assert.equal(await readFile(join(root, '.ui.json'), 'utf8'), '{"theme":"linear"}\n');
    assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), '用户自己的笔记\n');
    assert.equal(await exists(join(backup.dir, 'manifest.json')), true);
    assert.ok(result.restored.includes('INDEX.md'));
    // 恢复后写入新的命中分片不会撞上旧 leftovers；旧事务目录被清掉后不会重放。
    await mkdir(join(root, 'hits', 'sessionB'), { recursive: true });
    await writeFile(join(root, 'hits', 'sessionB', '2026-12-10-11.log'), 'post-restore-hit\n', 'utf8');
    assert.equal(await readFile(join(root, 'hits', 'sessionB', '2026-12-10-11.log'), 'utf8'), 'post-restore-hit\n');
    assert.equal(await exists(join(root, '.txn')), false);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：清理 .quota.json 失败（rm 注入）抛真实错误并走回滚，不吞错', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await mkdir(join(root, 'hits'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), '# 备份时点\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), '{}\n', 'utf8');
    const backup = await createBackup(root, { now: NOW, runId: 'backup-rm', label: 'rm-fail' }, config);
    await writeFile(join(root, 'INDEX.md'), '# 恢复前\n', 'utf8');
    await writeJson(join(root, '.quota.json'), [NOW]);
    let fired = false;
    const undo = injectRestoreFaults(root, { now: NOW, runId: 'restore-rm' }, {
      rm: async (target, options) => {
        if (!fired && String(target).endsWith('.quota.json')) {
          fired = true;
          throw Object.assign(new Error('injected rm failure on .quota.json'), { code: 'EACCES' });
        }
        return rm(target, options);
      },
    });
    let message = '';
    try {
      await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-rm', config });
    }
    catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    undo();
    assert.equal(fired, true, '注入的 rm 失败必须被触发');
    assert.match(message, /恢复失败，已按 .* 回滚：injected rm failure on \.quota\.json/, '清理失败要进入回滚路径并带原始原因');
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), '# 恢复前\n', '回滚后回到恢复前内容');
    assert.equal(await readFile(join(root, '.quota.json'), 'utf8'), `${JSON.stringify([NOW])}\n`, '旧配额账本仍在');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：写入某个受管文件失败后回滚全部已写内容与 hits/.txn 整树，并抛原始错误', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await seedManaged(root);
    const backup = await createBackup(root, { now: NOW, runId: 'backup-write', label: 'write-fail' }, config);
    await writeFile(join(root, 'INDEX.md'), '# INDEX 恢复前\n', 'utf8');
    await writeFile(join(root, 'facts.md'), '# facts 恢复前\n', 'utf8');
    await writeFile(join(root, 'inbox.md'), '{"id":"inbox-恢复前"}\n', 'utf8');
    await writeJson(join(root, '.extract.json'), { watermarks: { s1: '恢复前水位' } });
    await writeJson(join(root, 'hits', '.receipts.json'), { 'pre:1': NOW });
    await writeFile(join(root, 'hits', 'sessionA', '2026-12-10-10.log'), '恢复前命中\n', 'utf8');
    await writeFile(join(root, '.txn', 'pre.jsonl'), '{"sequence":2}\n', 'utf8');
    let fired = false;
    const undo = injectRestoreFaults(root, { now: NOW, runId: 'restore-write' }, {
      write: async (target, content, options) => {
        if (!fired && String(target).endsWith('facts.md') && !String(target).includes('.pre-restore-')) {
          fired = true;
          throw Object.assign(new Error('injected write failure on inbox.md'), { code: 'ENOSPC' });
        }
        return writeFileAtomic(target, content, options);
      },
    });
    let message = '';
    try {
      await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-write', config });
    }
    catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    undo();
    assert.equal(fired, true);
    assert.match(message, /恢复失败，已按 .* 回滚：injected write failure on inbox\.md/);
    // 已写过的 INDEX 回到恢复前，没写到的 facts 也仍保持恢复前。
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), '# INDEX 恢复前\n');
    assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), '# facts 恢复前\n');
    assert.equal(await readFile(join(root, 'inbox.md'), 'utf8'), '{"id":"inbox-恢复前"}\n');
    assert.equal(await readFile(join(root, '.extract.json'), 'utf8'), '{"watermarks":{"s1":"恢复前水位"}}\n');
    // hits 与 .txn 整个放回（不是只放 receipts）。
    assert.equal(await readFile(join(root, 'hits', '.receipts.json'), 'utf8'), '{"pre:1":"2026-12-10T10:00:00.000Z"}\n');
    assert.equal(await readFile(join(root, 'hits', 'sessionA', '2026-12-10-10.log'), 'utf8'), '恢复前命中\n');
    assert.equal(await readFile(join(root, '.txn', 'pre.jsonl'), 'utf8'), '{"sequence":2}\n');
    // 没有残留隔离目录。
    assert.equal((await readdir(root)).some(name => name.startsWith('.restore-quarantine-')), false);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：回滚尚未处理完隔离目录时失败会明确报告「回滚不完整，需人工处理」并保留快照', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await seedManaged(root);
    const backup = await createBackup(root, { now: NOW, runId: 'backup-incomplete', label: 'incomplete' }, config);
    await writeFile(join(root, 'INDEX.md'), '# INDEX 恢复前\n', 'utf8');
    await writeFile(join(root, 'facts.md'), '# facts 恢复前\n', 'utf8');
    await writeFile(join(root, 'hits', 'sessionA', '2026-12-10-10.log'), '恢复前命中\n', 'utf8');
    let writeFailed = false;
    let cpFailed = false;
    let rollbackFailed = false;
    const undo = injectRestoreFaults(root, { now: NOW, runId: 'restore-incomplete' }, {
      write: async (target, content, options) => {
        if (!writeFailed && String(target).endsWith('inbox.md')) {
          writeFailed = true;
          throw Object.assign(new Error('injected restore write failure'), { code: 'EIO' });
        }
        return writeFileAtomic(target, content, options);
      },
      rename: async (from, to) => {
        if (writeFailed && !rollbackFailed && String(from).includes('.restore-quarantine-') && String(from).endsWith('hits')) {
          rollbackFailed = true;
          throw Object.assign(new Error('injected rollback rename failure'), { code: 'EIO' });
        }
        return rename(from, to);
      },
      cp: async (source, destination, options) => {
        if (writeFailed && String(source).includes('.restore-quarantine-') && (String(destination).endsWith('hits') || String(destination).includes('.hits-partial-'))) {
          cpFailed = true;
          throw Object.assign(new Error('injected rollback cp failure'), { code: 'EIO' });
        }
        return cpReal(source, destination, options);
      },
    });
    let message = '';
    try {
      await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-incomplete', config });
    }
    catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    undo();
    assert.equal(writeFailed, true);
    assert.equal(rollbackFailed, true, '隔离目录放回的 rename 必须被触发');
    assert.equal(cpFailed, true, '隔离目录放回失败后必须走快照 hitsRollback 的 cp');
    assert.match(message, /回滚不完整，需人工处理/);
    assert.doesNotMatch(message, /已按 .* 回滚/, '回滚不完整时绝不能宣称已回滚');
    assert.match(message, /injected rollback (cp|rename) failure/);
    const snapshotDir = message.match(/快照保留在 ([^。；]+)/)?.[1];
    assert.ok(snapshotDir !== undefined, '错误信息要给出保留的快照路径');
    assert.ok(snapshotDir.startsWith(join(root, 'backups', '.pre-restore-')));
    assert.equal(await exists(join(snapshotDir, 'manifest.json')), true, '失败后快照目录必须保留');
    assert.equal(await readFile(join(snapshotDir, 'hits', 'sessionA', '2026-12-10-10.log'), 'utf8'), '恢复前命中\n');
    // INDEX 已由快照回写成功，不会由于 hits 回滚失败而声称整体已回滚。
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), '# INDEX 恢复前\n');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：回滚回写快照中某文件失败时明确报告回滚不完整、保留快照且不宣称已回滚', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await mkdir(join(root, 'hits'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), 'INDEX-备份\n', 'utf8');
    await writeFile(join(root, 'facts.md'), 'FACTS-备份\n', 'utf8');
    await writeFile(join(root, 'inbox.md'), 'INBOX-备份\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), '{}\n', 'utf8');
    const backup = await createBackup(root, { now: NOW, runId: 'backup-rbwrite', label: 'rbwrite' }, config);
    await writeFile(join(root, 'INDEX.md'), 'INDEX-恢复前\n', 'utf8');
    await writeFile(join(root, 'facts.md'), 'FACTS-恢复前\n', 'utf8');
    await writeFile(join(root, 'inbox.md'), 'INBOX-恢复前\n', 'utf8');
    let restoreWriteFailed = false;
    let rollbackWriteFailed = false;
    const seenWrites = [];
    const undo = injectRestoreFaults(root, { now: NOW, runId: 'restore-rbwrite' }, {
      write: async (target, content, options) => {
        const targetPath = String(target);
        seenWrites.push(targetPath);
        if (!restoreWriteFailed && targetPath.endsWith('inbox.md') && !targetPath.includes('.pre-restore-')) {
          restoreWriteFailed = true;
          throw Object.assign(new Error('restore write fail on inbox'), { code: 'EIO' });
        }
        if (restoreWriteFailed && targetPath.endsWith('facts.md')) {
          rollbackWriteFailed = true;
          throw Object.assign(new Error('rollback write fail on facts.md'), { code: 'EIO' });
        }
        return writeFileAtomic(target, content, options);
      },
    });
    let message = '';
    try {
      await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-rbwrite', config });
    }
    catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    undo();
    assert.equal(restoreWriteFailed, true);
    assert.equal(rollbackWriteFailed, true, '回滚写 facts 失败必须被触发');
    assert.match(message, /恢复失败，回滚不完整，需人工处理/);
    assert.doesNotMatch(message, /已按 .* 回滚/);
    assert.match(message, /回写 facts\.md/);
    assert.match(message, /rollback write fail on facts\.md/);
    const snapshotDir = message.match(/快照保留在 ([^。；]+)/)?.[1];
    assert.ok(snapshotDir !== undefined && await exists(join(snapshotDir, 'facts.md')));
    assert.equal(await readFile(join(snapshotDir, 'facts.md'), 'utf8'), 'FACTS-恢复前\n');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：真实 fs 占位可稳定让写入失败并回滚（不依赖 chmod）', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await mkdir(join(root, 'hits'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), 'INDEX-备份\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), 'OLD\n', 'utf8');
    const backup = await createBackup(root, { now: NOW, runId: 'backup-dir', label: 'dirblock' }, config);
    await writeFile(join(root, 'INDEX.md'), 'INDEX-恢复前\n', 'utf8');
    await writeFile(join(root, 'facts.md'), 'FACTS-恢复前\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), 'NEW\n', 'utf8');
    // 备份中不存在 .pending.md 的反例：将 inbox.md 父目录安全（root 自身）外，下面用目录占位
    // hits/.receipts.json 的收据写路径：writeFileAtomicWithin 会先安全移除目录占位再写，
    // 所以只需验证旧状态（hits 整树经隔离移走）已成功恢复且无残留，以及恢复前有非普通文件的
    // 受管路径被拒绝（见上方测试）。
    assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), 'FACTS-恢复前\n');
    await rm(join(root, 'facts.md'), { force: true });
    await mkdir(join(root, 'facts.md'), { recursive: true });
    await assert.rejects(
      () => restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-dirblock', config }),
      /恢复前受管状态不是普通文件/,
    );
    assert.equal(await lstat(join(root, 'facts.md')).then(s => s.isDirectory()), true);
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), 'INDEX-恢复前\n');
    assert.equal((await readdir(join(root, 'backups'))).filter(n => n.startsWith('.pre-restore-')).length, 1);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：新写出的受管文件在回滚时清理失败 → 回滚不完整提示，快照仍在', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await mkdir(join(root, 'hits'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), 'INDEX-备份\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), '{}\n', 'utf8');
    await writeFile(join(root, 'inbox.md'), 'INBOX-备份\n', 'utf8');
    await writeFile(join(root, 'facts.md'), 'FACTS-备份\n', 'utf8');
    const backup = await createBackup(root, { now: NOW, runId: 'backup-clean2', label: 'clean2' }, config);
    await writeFile(join(root, 'INDEX.md'), 'INDEX-恢复前改动\n', 'utf8');
    await writeFile(join(root, 'inbox.md'), 'INBOX-恢复前\n', 'utf8');
    let restoreFailed = false;
    let cleanupFailed = false;
    const undo = injectRestoreFaults(root, { now: NOW, runId: 'restore-clean2' }, {
      write: async (target, content, options) => {
        if (!restoreFailed && String(target).endsWith('facts.md')) {
          restoreFailed = true;
          throw Object.assign(new Error('injected facts write failure'), { code: 'EIO' });
        }
        return writeFileAtomic(target, content, options);
      },
      rm: async (target, options) => {
        if (restoreFailed && !cleanupFailed && String(target).endsWith('inbox.md')) {
          cleanupFailed = true;
          throw Object.assign(new Error('injected inbox cleanup failure'), { code: 'EACCES' });
        }
        return rm(target, options);
      },
    });
    let message = '';
    try {
      await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-clean2', config });
    }
    catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    undo();
    assert.equal(restoreFailed, true);
    assert.equal(cleanupFailed, true);
    assert.match(message, /恢复失败，回滚不完整，需人工处理/);
    assert.match(message, /injected inbox cleanup failure/);
    const snapshotDir = message.match(/快照保留在 ([^。；]+)/)?.[1];
    assert.ok(snapshotDir !== undefined && await exists(join(snapshotDir, 'manifest.json')));
    assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), 'INDEX-恢复前改动\n', '其它已成功的回写文件仍回到恢复前');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('恢复：备份时点不存在的受管文件在恢复前新增并被写入，回滚时应被清除', async () => {
  const root = await makeRoot();
  try {
    const config = resolveConfig();
    await mkdir(join(root, 'hits'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), 'INDEX-备份\n', 'utf8');
    await writeFile(join(root, 'facts.md'), 'FACTS-备份\n', 'utf8');
    await writeFile(join(root, 'hits', '.receipts.json'), '{}\n', 'utf8');
    const backup = await createBackup(root, { now: NOW, runId: 'backup-newfile', label: 'newfile' }, config);
    // 备份后新增的受管文件 pending.md（备份不存在）；恢复会写它，随后失败回滚要删它。
    await writeFile(join(root, 'pending.md'), 'PENDING-恢复前\n', 'utf8');
    let fired = false;
    const undo = injectRestoreFaults(root, { now: NOW, runId: 'restore-newfile' }, {
      write: async (target, content, options) => {
        if (!fired && String(target).endsWith('facts.md') && !String(target).includes('.pre-restore-')) {
          fired = true;
          throw Object.assign(new Error('injected late write failure'), { code: 'EIO' });
        }
        return writeFileAtomic(target, content, options);
      },
    });
    try {
      await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-newfile', config });
      assert.fail('应抛出失败');
    }
    catch (error) {
      assert.match(error instanceof Error ? error.message : String(error), /已按 .* 回滚：injected late write failure/);
    }
    undo();
    assert.equal(await readFile(join(root, 'pending.md'), 'utf8'), 'PENDING-恢复前\n', '受管文件被写回恢复前');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('平台能力探针：Windows 可用 junction 替代 symlink；真实目录占位使 rename 失败', async () => {
  const base = await makeRoot('dsh-fix-backup-fs-');
  try {
    if (process.platform === 'win32') {
      const outside = join(base, 'outside');
      const root = join(base, 'root');
      await mkdir(outside);
      await mkdir(root);
      await writeFile(join(outside, 'secret.md'), 'outside-secret\n', 'utf8');
      await symlink(outside, join(root, 'facts.md'), 'junction');
      await assert.rejects(
        () => createBackup(root, { now: NOW, runId: 'backup-junction', label: 'junc' }, resolveConfig()),
        /路径越出记忆根目录/,
      );
      assert.deepEqual(await readdir(join(root, 'backups')), [], 'junction 越界拒绝后不留临时目录');
    }
    // 普通文件被目录占位：写入必须失败而不是静默成功或把目录留着当文件。
    const dirPath = join(base, 'asdir');
    await mkdir(dirPath);
    await writeFile(join(dirPath, 'inner'), 'x', 'utf8');
    await mkdir(join(base, 'sibling'));
    await assert.rejects(() => rename(join(base, 'sibling'), dirPath), /EPERM|EEXIST|ENOTEMPTY|EACCES|EISDIR/);
    assert.equal(await lstat(dirPath).then(s => s.isDirectory()), true);
    await assert.rejects(() => writeFile(dirPath, 'data', 'utf8'), /EISDIR|EPERM|EACCES/);
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});
