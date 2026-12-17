/**
 * 阶段 2c-2 回归：恢复可回滚、保留期不删未提交日志、inbox 加锁与修剪（1.3.7）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { createBackup, restoreBackup } from '../dist/storage/backup.js';
import { pruneRetention } from '../dist/storage/retention.js';
import { appendInbox, readInbox, updateInboxStatus, pruneInbox, writeInbox } from '../dist/storage/inbox.js';
import { transactionFileStem } from '../dist/core/journal.js';

const NOW = '2026-12-07T10:00:00.000Z';
const DAY = 86_400_000;

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function entry(id, topic, summary, extra = {}) {
    return {
        id, file: 'facts.md', zone: 'hot', tags: ['t1', 't2', 't3'],
        lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
        fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic, summary, ...extra,
    };
}
function body(id, topic, value) {
    return { id, key: topic, value, reason: '', tags: ['t1', 't2', 't3'], eventAt: null, observedAt: NOW, updatedAt: NOW };
}
function inboxItem(id, status, topic = `主题${id}`) {
    return { id, topic, summary: '摘要', tags: [], confidence: '中', reason: '', source: {}, status, createdAt: NOW };
}

test('恢复前自动留回滚快照，备份里的事务日志不会被重放', async () => {
    const root = await workdir('dsh-fix2c-restore-');
    try {
        const config = resolveConfig();
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([entry('m-aaa00000001', '主题', '摘要')]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine(body('m-aaa00000001', '主题', '摘要'))}\n`, 'utf8');
        // 备份时点存在未提交的事务日志。
        const stem = transactionFileStem('2026-12-07T09:00:00.000Z', '1');
        await mkdir(join(root, '.txn'), { recursive: true });
        await writeFile(join(root, '.txn', `${stem}.jsonl`), '{"sequence":1}\n', 'utf8');
        await writeFile(join(root, '.txn', `${stem}.meta`), '{"runId":"x"}\n', 'utf8');

        const backup = await createBackup(root, { now: NOW, runId: 'backup-1' }, config);
        // 备份之后改坏 INDEX。
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([entry('m-bbb00000001', '改坏的', '改坏的')]), 'utf8');

        const result = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-1', config });
        assert.ok(result.rollbackDir.length > 0, '必须留下回滚快照');
        assert.ok(result.restored.includes('INDEX.md'));
        assert.ok(!result.restored.some(name => name.startsWith('.txn/')), '备份里的事务日志不能被写回');
        // 恢复会整个删掉 .txn（连同备份里那份 journal），之后不再重放。
        await assert.rejects(() => readdir(join(root, '.txn')), /ENOENT/);

        const index = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(index.includes('m-aaa00000001'), 'INDEX 必须回到备份时点');
        assert.ok(!index.includes('m-bbb00000001'));

        // 回滚快照本身是一份可用的备份
        const rollbackManifest = JSON.parse(await readFile(join(result.rollbackDir, 'manifest.json'), 'utf8'));
        assert.ok(rollbackManifest.files['INDEX.md'], '回滚快照必须含 INDEX');
        assert.equal(
            await readFile(join(result.rollbackDir, 'INDEX.md'), 'utf8'),
            serializeIndexTable([entry('m-bbb00000001', '改坏的', '改坏的')]),
            '回滚快照保存的是恢复前的状态',
        );
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('保留期清理绝不删除未提交的事务日志', async () => {
    const root = await workdir('dsh-fix2c-txn-');
    try {
        const config = resolveConfig({ snapshot_keep_h: 48 });
        const old = new Date(Date.parse(NOW) - 30 * DAY);
        const txn = join(root, '.txn');
        await mkdir(txn, { recursive: true });
        // 未提交：只有 jsonl + meta，没有 .done。这是 reconcile 留存的凭据，绝不能删。
        const pendingStem = transactionFileStem('2026-11-01T10:00:00.000Z', '1');
        await writeFile(join(txn, `${pendingStem}.jsonl`), '{}\n', 'utf8');
        await writeFile(join(txn, `${pendingStem}.meta`), '{}\n', 'utf8');
        // 已提交：jsonl + meta + done，可以清。
        const doneStem = transactionFileStem('2026-11-02T10:00:00.000Z', '1');
        await writeFile(join(txn, `${doneStem}.jsonl`), '{}\n', 'utf8');
        await writeFile(join(txn, `${doneStem}.meta`), '{}\n', 'utf8');
        await writeFile(join(txn, `${doneStem}.done`), '{}\n', 'utf8');
        for (const name of await readdir(txn))
            await utimes(join(txn, name), old, old);

        const removed = await pruneRetention(root, config, NOW);
        const left = (await readdir(txn)).sort();
        assert.ok(left.includes(`${pendingStem}.jsonl`), '未提交的 journal 必须保留');
        assert.ok(left.includes(`${pendingStem}.meta`), '未提交的 meta 必须保留');
        // M5b：已提交（.done 存在）的三件套属于残留，整组清理；非归档（meta 未声明 advanceCursor:true）
        // 不推进 cursor，避免跳过它小时的归档。
        assert.ok(!left.includes(`${doneStem}.jsonl`), '已提交的 journal 可以清');
        assert.ok(!left.includes(`${doneStem}.meta`), '已提交的 meta 可以清');
        assert.ok(!left.includes(`${doneStem}.done`), '已提交标记连同残留一起清，不留孤儿 .done');
        assert.equal(removed.journals, 3, '已提交的三件套整组清掉');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('inbox 并发写入不再丢用户的决定', async () => {
    const root = await workdir('dsh-fix2c-inbox-race-');
    try {
        await writeInbox(root, [inboxItem('c-1', 'pending')]);
        // 面板拒绝 c-1，同时自动提取追加 c-2：两边并发。
        await Promise.all([
            updateInboxStatus(root, 'c-1', 'rejected'),
            appendInbox(root, inboxItem('c-2', 'pending')),
        ]);
        const entries = await readInbox(root);
        const byId = new Map(entries.map(item => [item.id, item]));
        assert.equal(byId.get('c-1')?.status, 'rejected', '用户的拒绝决定不能丢');
        assert.equal(byId.get('c-2')?.status, 'pending', '新候选不能丢');
        assert.equal(entries.length, 2);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('pruneInbox 在 pending 超过上限时真的能修剪', async () => {
    const root = await workdir('dsh-fix2c-inbox-prune-');
    try {
        const entries = [];
        for (let i = 0; i < 250; i += 1) entries.push(inboxItem(`p${i}`, 'pending'));
        for (let i = 0; i < 10; i += 1) entries.push(inboxItem(`r${i}`, 'accepted'));
        await writeInbox(root, entries);
        const removed = await pruneInbox(root);
        assert.equal(removed, 10, 'pending 超上限时已处理的 10 条必须被清掉');
        assert.equal((await readInbox(root)).length, 250);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('pruneInbox 在 pending 未超上限时保留最近的已处理记录', async () => {
    const root = await workdir('dsh-fix2c-inbox-prune2-');
    try {
        const entries = [];
        for (let i = 0; i < 150; i += 1) entries.push(inboxItem(`p${i}`, 'pending'));
        for (let i = 0; i < 100; i += 1) entries.push(inboxItem(`r${i}`, 'accepted'));
        await writeInbox(root, entries);
        const removed = await pruneInbox(root);
        assert.equal(removed, 50, '保留 50 条已处理记录');
        const left = await readInbox(root);
        assert.equal(left.filter(item => item.status === 'pending').length, 150, 'pending 全部保留');
        assert.equal(left.filter(item => item.status === 'accepted').length, 50);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
