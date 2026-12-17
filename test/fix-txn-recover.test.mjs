/**
 * 阶段 4 回归：事务 stem 与崩溃恢复的 cursor 语义（1.3.8）。
 *
 * 修之前的两个缺陷：
 *   1. 事务文件名只有 `<hour>#<version>`，同小时同版本必然重名：
 *      上一轮未应用的 journal 会被下一轮 prepareTransaction 同名覆盖，永久丢失。
 *   2. recoverTransactions 收尾一律 commitTransaction（advanceCursor 缺省 true），
 *      于是 memory_remember / 导入产生的事务被当归档提交，把 cursor 推到它的 hour，
 *      那一小时的整轮归档被永久跳过。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hashContent, transactionFileStem } from '../dist/core/journal.js';
import {
    parseTransactionStem, prepareTransaction, readCursorHour, recoverTransactions, stemOf,
} from '../dist/storage/transaction.js';

const HOUR = '2026-12-07T10:00:00.000Z';
const LATER = '2026-12-07T11:00:00.000Z';

async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function operation(target, before, after, sequence) {
    const phase = target === 'decay-report.md' ? 'report' : (target === 'INDEX.md' ? 'index' : 'body');
    return {
        sequence, phase, target,
        beforeHash: hashContent(before), afterHash: hashContent(after), payload: after,
    };
}
function transaction(runId, operations, hour = HOUR) {
    return { runId, hour, archiveVersion: '1', operations };
}
async function transactionFiles(root) {
    try {
        return (await readdir(join(root, '.txn'))).sort();
    }
    catch {
        return [];
    }
}

test('同小时同版本、不同 runId 的两次 prepare 不互相覆盖', async () => {
    const root = await workdir('dsh-fix4-txn-stem-');
    try {
        const first = await prepareTransaction(root, transaction('run-a', [
            operation('facts.md', null, 'A\n', 1),
        ]));
        const second = await prepareTransaction(root, transaction('run-b', [
            operation('INDEX.md', null, 'B\n', 1),
        ]));
        assert.notEqual(first, second, '同小时两次 prepare 的文件名必须不同');
        const files = await transactionFiles(root);
        assert.ok(files.includes(`${first}.jsonl`), '第一轮 journal 必须还在');
        assert.ok(files.includes(`${second}.jsonl`), '第二轮 journal 必须存在');
        assert.deepEqual(parseTransactionStem(first), { hour: HOUR, archiveVersion: '1', runId: 'run-a' });
        assert.deepEqual(parseTransactionStem(second), { hour: HOUR, archiveVersion: '1', runId: 'run-b' });
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('同小时两次未完成事务都能被恢复，且不推进归档 cursor', async () => {
    const root = await workdir('dsh-fix4-txn-both-');
    try {
        const first = await prepareTransaction(root, transaction('remember-1', [
            operation('facts.md', null, 'A\n', 1),
        ]));
        const second = await prepareTransaction(root, transaction('remember-2', [
            operation('INDEX.md', null, 'B\n', 1),
        ]));
        const report = await recoverTransactions(root);
        assert.deepEqual([...report.recovered].sort(), [first, second].sort(), '两条事务都不能丢');
        assert.deepEqual(report.reconciled, []);
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), 'A\n');
        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), 'B\n');
        assert.equal(await readCursorHour(root), null, 'memory_remember 形状的事务不得推进 cursor');
        assert.deepEqual(await transactionFiles(root), [], '恢复完必须清掉三件套');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('归档事务（写 decay-report.md）恢复时推进 cursor，避免重复消费该小时', async () => {
    const root = await workdir('dsh-fix4-txn-archive-');
    try {
        const stem = await prepareTransaction(root, transaction(`${HOUR}#scheduler`, [
            operation('INDEX.md', null, 'I\n', 1),
            operation('decay-report.md', null, 'report\n', 2),
        ]));
        const meta = JSON.parse(await readFile(join(root, '.txn', `${stem}.meta`), 'utf8'));
        assert.equal(meta.advanceCursor, true, '归档事务必须标记推进 cursor');
        assert.equal(meta.runId, `${HOUR}#scheduler`);

        const report = await recoverTransactions(root);
        assert.deepEqual(report.recovered, [stem]);
        assert.equal(await readCursorHour(root), HOUR, '归档事务恢复后 cursor 前进到该小时');
        assert.equal(await readFile(join(root, 'decay-report.md'), 'utf8'), 'report\n');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('已提交但清理中断的非归档事务（.done 残留）不推进 cursor', async () => {
    const root = await workdir('dsh-fix4-txn-done-');
    try {
        const stem = await prepareTransaction(root, transaction('remember-crash', [
            operation('facts.md', null, 'A\n', 1),
        ]));
        // 模拟 commitTransaction 写完 .done 就崩溃：三件套都在，cursor 还没被扣掉。
        await writeFile(join(root, '.txn', `${stem}.done`), `${JSON.stringify({ runId: 'remember-crash', hour: HOUR })}\n`);
        const report = await recoverTransactions(root);
        assert.deepEqual(report.completed, [stem]);
        assert.deepEqual(report.recovered, []);
        assert.equal(await readCursorHour(root), null, '.done 残留的写入事务不得推进 cursor');
        assert.deepEqual(await transactionFiles(root), []);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('旧命名格式（没有 runId 段）仍能被识别与恢复', async () => {
    const root = await workdir('dsh-fix4-txn-legacy-');
    try {
        const legacy = transactionFileStem(HOUR, '1');
        assert.equal(legacy.includes('#'), false, '旧格式文件名里不应有裸 #');
        await mkdir(join(root, '.txn'), { recursive: true });
        await writeFile(join(root, '.txn', `${legacy}.jsonl`),
            `${JSON.stringify(operation('facts.md', null, 'legacy\n', 1))}\n`, 'utf8');
        await writeFile(join(root, '.txn', `${legacy}.meta`),
            `${JSON.stringify({ runId: 'legacy-run', hour: HOUR, archiveVersion: '1' })}\n`, 'utf8');

        assert.deepEqual(parseTransactionStem(legacy), { hour: HOUR, archiveVersion: '1' });
        const report = await recoverTransactions(root);
        assert.deepEqual(report.recovered, [legacy], '旧格式 journal 必须还能恢复');
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), 'legacy\n');
        assert.equal(await readCursorHour(root), null, '旧 meta 没有 advanceCursor 时保守不推进');
        assert.deepEqual(await transactionFiles(root), []);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('同小时新旧命名混在一起也能全部恢复', async () => {
    const root = await workdir('dsh-fix4-txn-mixed-');
    try {
        const legacy = transactionFileStem(HOUR, '1');
        await mkdir(join(root, '.txn'), { recursive: true });
        await writeFile(join(root, '.txn', `${legacy}.jsonl`),
            `${JSON.stringify(operation('faded.md', null, 'old\n', 1))}\n`, 'utf8');
        const fresh = await prepareTransaction(root, transaction('run-new', [
            operation('facts.md', null, 'new\n', 1),
        ]));
        assert.notEqual(fresh, legacy);

        const report = await recoverTransactions(root);
        assert.deepEqual([...report.recovered].sort(), [legacy, fresh].sort());
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), 'new\n');
        assert.equal(await readFile(join(root, 'faded.md'), 'utf8'), 'old\n');
        assert.equal(await readCursorHour(root), null);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('prepareTransaction 显式 advanceCursor 覆盖形状判定', async () => {
    const root = await workdir('dsh-fix4-txn-override-');
    try {
        const asArchive = await prepareTransaction(root, transaction('remember-shape', [
            operation('facts.md', null, 'A\n', 1),
        ]), { advanceCursor: true });
        const asWrite = await prepareTransaction(root, transaction(`${LATER}#scheduler`, [
            operation('decay-report.md', null, 'r\n', 1),
        ], LATER), { advanceCursor: false });
        const metaOf = async stem => JSON.parse(await readFile(join(root, '.txn', `${stem}.meta`), 'utf8'));
        assert.equal((await metaOf(asArchive)).advanceCursor, true);
        assert.equal((await metaOf(asWrite)).advanceCursor, false);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('stemOf 与 parseTransactionStem 往返：runId 含 # 与 : 也安全', () => {
    const tx = transaction('2026-12-07T10:00:00.000Z#scheduler', [operation('facts.md', null, 'x', 1)]);
    const stem = stemOf(tx);
    assert.deepEqual(parseTransactionStem(stem), {
        hour: HOUR, archiveVersion: '1', runId: '2026-12-07T10:00:00.000Z#scheduler',
    });
    assert.equal(/[\\/:*?"<>|]/.test(stem), false, '文件名不能含 Windows 非法字符');
    // 旧格式仍然是两段语义
    assert.deepEqual(parseTransactionStem(transactionFileStem(HOUR, '2')), { hour: HOUR, archiveVersion: '2' });
});