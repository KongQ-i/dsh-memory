/**
 * 审查回归：同一小时重试复用同一 runId 时，prepareTransaction 不得覆盖未决事务日志。
 *
 * 修之前 reclaim-<hour> / consolidate-<hour> / <hour>#scheduler 这类固定 runId
 * 生成的 stem 完全相同，第二次 prepare 会原子覆盖旧 .jsonl/.meta：
 * 停在 reconcile 的人工凭据丢失，崩溃恢复也再也看不到旧事务。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hashContent, transactionFileStem } from '../dist/core/journal.js';
import {
    applyTransaction, commitTransaction, parseTransactionStem,
    prepareTransaction, readCursorHour, recoverTransactions, stemOf,
} from '../dist/storage/transaction.js';

const HOUR = '2026-12-07T10:00:00.000Z';
const LATER = '2026-12-07T11:00:00.000Z';
const NOW = '2026-12-07T10:30:00.000Z';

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

async function readArtifacts(root, stem) {
    return {
        journal: await readFile(join(root, '.txn', `${stem}.jsonl`), 'utf8'),
        meta: await readFile(join(root, '.txn', `${stem}.meta`), 'utf8'),
    };
}

test('已有未决 journal 时同 runId 再次 prepare 不覆盖旧文件，并追加唯一后缀', async () => {
    const root = await workdir('dsh-review-txn-suffix-');
    try {
        const runId = `reclaim-${HOUR}`;
        const firstTx = transaction(runId, [operation('facts.md', null, 'old\n', 1)]);
        const first = await prepareTransaction(root, firstTx);
        assert.equal(first, stemOf(firstTx), '正常单次 prepare 仍返回原来的确定性 stem');
        const old = await readArtifacts(root, first);

        const secondTx = transaction(runId, [operation('facts.md', 'old\n', 'new\n', 1)]);
        const second = await prepareTransaction(root, secondTx);
        assert.notEqual(second, first, '同 runId 重试必须拿到不同的 stem');
        assert.ok(second.startsWith(`${first}@`), '新 stem 在旧 stem 后追加后缀');
        assert.deepEqual(parseTransactionStem(second), {
            hour: HOUR, archiveVersion: '1', runId,
        }, '后缀不能污染解析出的 hour / archiveVersion / runId');
        assert.deepEqual(await readArtifacts(root, first), old, '旧 .jsonl / .meta 必须逐字节保持不变');
        assert.deepEqual(parseTransactionStem(first), { hour: HOUR, archiveVersion: '1', runId });
        assert.deepEqual(JSON.parse((await readArtifacts(root, second)).meta).runId, runId);
        assert.deepEqual(await transactionFiles(root), [
            `${first}.jsonl`, `${first}.meta`, `${second}.jsonl`, `${second}.meta`,
        ].sort(), 'prepare 返回后不残留 .claim 占位，两份日志都在');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('旧 journal 未决时新事务可独立提交，旧文件不动且恢复仍能找到旧 journal', async () => {
    const root = await workdir('dsh-review-txn-commit-');
    try {
        const runId = `${HOUR}#scheduler`;
        const oldTx = transaction(runId, [operation('facts.md', null, 'A\n', 1)]);
        const oldStem = await prepareTransaction(root, oldTx);
        const old = await readArtifacts(root, oldStem);

        const newTx = transaction(runId, [operation('INDEX.md', null, 'B\n', 1)]);
        const newStem = await prepareTransaction(root, newTx);
        assert.notEqual(newStem, oldStem);
        const applied = await applyTransaction(root, newTx);
        assert.equal(applied.status, 'applied');
        assert.equal(applied.written, 1);
        // 调用方不保存 prepare 的返回值，只把同一个 transaction 对象传给 commit。
        await commitTransaction(root, newTx, NOW, { advanceCursor: false });

        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), 'B\n');
        assert.deepEqual(await readArtifacts(root, oldStem), old, '新事务提交后旧 journal/meta 必须原样保留');
        assert.deepEqual(await transactionFiles(root), [`${oldStem}.jsonl`, `${oldStem}.meta`].sort(),
            '只清掉新事务自己的后缀三件套');
        assert.equal(await readCursorHour(root), null, '显式 advanceCursor:false 不被重试路径破坏');

        const report = await recoverTransactions(root);
        assert.deepEqual(report.recovered, [oldStem], '恢复必须按旧 stem 找到旧 journal');
        assert.deepEqual(report.reconciled, []);
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), 'A\n');
        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), 'B\n');
        assert.deepEqual(await transactionFiles(root), [], '旧事务恢复完也清干净');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('旧 journal 停在 reconcile 时同 runId 重试提交不会抹掉人工凭据，恢复仍报 reconcile', async () => {
    const root = await workdir('dsh-review-txn-reconcile-');
    try {
        const runId = `consolidate-${HOUR}`;
        const oldTx = transaction(runId, [operation('facts.md', null, 'planned\n', 1)]);
        const oldStem = await prepareTransaction(root, oldTx);
        const old = await readArtifacts(root, oldStem);
        // 事务还没应用，正文已被别的进程改成未知内容：旧日志从此只能转人工。
        await writeFile(join(root, 'facts.md'), 'external\n', 'utf8');

        const retryTx = transaction(runId, [operation('facts.md', 'external\n', 'retry\n', 1)]);
        const retryStem = await prepareTransaction(root, retryTx);
        assert.notEqual(retryStem, oldStem);
        assert.deepEqual(await readArtifacts(root, oldStem), old, '重试 prepare 不得覆盖未决日志');
        assert.equal((await applyTransaction(root, retryTx)).status, 'applied');
        await commitTransaction(root, retryTx, NOW, { advanceCursor: false });
        assert.deepEqual(await readArtifacts(root, oldStem), old, '重试提交也不得删除或改写旧日志');
        assert.deepEqual(await transactionFiles(root), [`${oldStem}.jsonl`, `${oldStem}.meta`].sort());

        const report = await recoverTransactions(root);
        assert.deepEqual(report.reconciled, [{ stem: oldStem, target: 'facts.md' }],
            '恢复仍能读到旧 journal 并转人工');
        assert.deepEqual(report.recovered, []);
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), 'retry\n', '未知内容不被旧事务覆盖');
        assert.deepEqual(await readArtifacts(root, oldStem), old, '人工凭据（.jsonl/.meta）必须继续保留');
        assert.match(await readFile(join(root, 'reconcile.log'), 'utf8'), new RegExp(`${runId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} facts\\.md`));
        assert.equal(await readCursorHour(root), null);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('只有遗留 meta 或 done 的同名 stem 也让位给后缀', async () => {
    const root = await workdir('dsh-review-txn-leftovers-');
    try {
        await mkdir(join(root, '.txn'), { recursive: true });
        const metaTx = transaction(`consolidate-${HOUR}`, [operation('facts.md', null, 'x\n', 1)]);
        const metaBase = stemOf(metaTx);
        await writeFile(join(root, '.txn', `${metaBase}.meta`), '{"runId":"legacy-meta"}\n', 'utf8');
        const withMeta = await prepareTransaction(root, metaTx);
        assert.notEqual(withMeta, metaBase);
        assert.ok(withMeta.startsWith(`${metaBase}@`));
        assert.equal(await readFile(join(root, '.txn', `${metaBase}.meta`), 'utf8'), '{"runId":"legacy-meta"}\n');

        const doneTx = transaction(`${LATER}#scheduler`, [operation('INDEX.md', null, 'y\n', 1)], LATER);
        const doneBase = stemOf(doneTx);
        await writeFile(join(root, '.txn', `${doneBase}.done`), '{"runId":"orphan"}\n', 'utf8');
        const withDone = await prepareTransaction(root, doneTx);
        assert.notEqual(withDone, doneBase);
        assert.ok(withDone.startsWith(`${doneBase}@`));
        assert.equal(await readFile(join(root, '.txn', `${doneBase}.done`), 'utf8'), '{"runId":"orphan"}\n');

        // 同一签名继续重试会继续递增后缀，三份都各自独立。
        const third = await prepareTransaction(root, transaction(`${LATER}#scheduler`, [
            operation('INDEX.md', 'y\n', 'z\n', 1),
        ], LATER));
        assert.notEqual(third, doneBase);
        assert.notEqual(third, withDone);
        assert.ok(third.startsWith(`${doneBase}@`));
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('并发 prepare 同一 runId 时各自拿到唯一 stem，不互相覆盖', async () => {
    const root = await workdir('dsh-review-txn-concurrent-');
    try {
        const runId = `reclaim-${HOUR}`;
        const targets = ['facts.md', 'faded.md', 'INDEX.md', 'pending.md'];
        const txs = targets.map((target, index) => transaction(runId, [
            operation(target, null, `payload-${index}\n`, 1),
        ]));
        const stems = await Promise.all(txs.map(tx => prepareTransaction(root, tx)));
        assert.equal(new Set(stems).size, txs.length, '并发 prepare 的 stem 必须两两不同');
        for (const [index, stem] of stems.entries()) {
            assert.ok(stem === stemOf(txs[index]) || stem.startsWith(`${stemOf(txs[index])}@`));
            const artifacts = await readArtifacts(root, stem);
            assert.ok(artifacts.journal.includes(`payload-${index}`), '每个 journal 保留自己的内容');
            assert.equal(JSON.parse(artifacts.meta).runId, runId);
        }
        assert.deepEqual(await transactionFiles(root), stems.flatMap(stem => [`${stem}.jsonl`, `${stem}.meta`]).sort());
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('commit 退化到目录扫描时落到最新后缀，不误提交旧 base', async () => {
    const root = await workdir('dsh-review-txn-clone-');
    try {
        const runId = `reclaim-${HOUR}`;
        const oldTx = transaction(runId, [operation('facts.md', null, 'A\n', 1)]);
        const oldStem = await prepareTransaction(root, oldTx);
        const old = await readArtifacts(root, oldStem);
        const newTx = transaction(runId, [operation('faded.md', null, 'B\n', 1)]);
        const newStem = await prepareTransaction(root, newTx);
        assert.notEqual(newStem, oldStem);

        // 模拟调用方复制了 transaction 对象：拿不到 prepare 时的内存映射，只能按目录解析。
        const copy = { ...newTx, operations: [...newTx.operations] };
        assert.equal((await applyTransaction(root, copy)).status, 'applied');
        await commitTransaction(root, copy, NOW, { advanceCursor: false });
        assert.deepEqual(await readArtifacts(root, oldStem), old, '旧 base 不能被新事务的提交清掉');
        assert.deepEqual(await transactionFiles(root), [`${oldStem}.jsonl`, `${oldStem}.meta`].sort());
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('解析后缀 stem：runId 自身以 @数字 结尾也不混淆，旧格式同样可带后缀', () => {
    const tx = transaction(`reclaim-${HOUR}@1`, [operation('facts.md', null, 'x\n', 1)]);
    const base = stemOf(tx);
    assert.equal(base.includes('@'), false, 'runId 中的 @ 会被编码');
    assert.deepEqual(parseTransactionStem(`${base}@12`), {
        hour: HOUR, archiveVersion: '1', runId: `reclaim-${HOUR}@1`,
    });
    const legacy = transactionFileStem(HOUR, '2');
    assert.deepEqual(parseTransactionStem(`${legacy}@1`), { hour: HOUR, archiveVersion: '2' });
});
