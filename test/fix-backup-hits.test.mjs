/**
 * 1.10.0 备份恢复的两处数据保护回归。
 *
 * 1. 恢复失败回滚必须把 hits/ 整树放回去——旧实现只快照了 hits/.receipts.json，
 *    而 stale 列表会把整个 hits/ 删掉，回滚后未消费命中分片与审计历史永久消失。
 * 2. 恢复到空目录（灾难恢复主用例）曾经直接 ENOENT：先 realpath 父目录再建目录，
 *    而空库里没有 hits/、.txn/。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { createBackup, restoreBackup } from '../dist/storage/backup.js';

const NOW = '2026-12-10T10:00:00.000Z';
const HOUR_KEY = '2026-12-10T09%3A00%3A00.000Z';

function entry(id, topic, summary) {
    return {
        id, file: 'facts.md', zone: 'hot', tags: ['t1', 't2', 't3'],
        lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
        fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic, summary,
    };
}
function body(id, topic, value) {
    return { id, key: topic, value, reason: '', tags: ['t1', 't2', 't3'], eventAt: null, observedAt: NOW, updatedAt: NOW };
}

async function seedRoot() {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fix-hits-'));
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable([entry('m-aaa00000001', '主题', '摘要')]), 'utf8');
    await writeFile(join(root, 'facts.md'), `${serializeBodyLine(body('m-aaa00000001', '主题', '摘要'))}\n`, 'utf8');
    // 未消费命中分片 + 已消费审计历史，二者都必须活过回滚。
    await mkdir(join(root, 'hits', 'sessionA'), { recursive: true });
    await writeFile(join(root, 'hits', 'sessionA', `${HOUR_KEY}.log`), 'hit-line\n', 'utf8');
    await mkdir(join(root, 'hits', 'consumed', 'sessionA'), { recursive: true });
    await writeFile(join(root, 'hits', 'consumed', 'sessionA', `${HOUR_KEY}.log`), 'old-hit\n', 'utf8');
    return root;
}

test('回滚快照覆盖 hits/ 整树（失败回滚才能放回去）', async () => {
    const root = await seedRoot();
    try {
        const config = resolveConfig();
        const backup = await createBackup(root, { now: NOW, runId: 'backup-1' }, config);
        // 备份之后库里有新的命中，恢复时该状态会被整个删掉、写进回滚快照。
        await writeFile(join(root, 'hits', 'sessionA', `${HOUR_KEY}.log`), 'hit-line-2\n', 'utf8');

        const result = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-1', config });
        assert.ok(result.rollbackDir.length > 0, '必须留下回滚快照');
        // 恢复前的 hits/ 整树必须进快照，否则一旦中途写盘失败就永久丢失。
        assert.equal(
            await readFile(join(result.rollbackDir, 'hits', 'sessionA', `${HOUR_KEY}.log`), 'utf8'),
            'hit-line-2\n',
            '未消费命中分片必须进回滚快照',
        );
        assert.equal(
            await readFile(join(result.rollbackDir, 'hits', 'consumed', 'sessionA', `${HOUR_KEY}.log`), 'utf8'),
            'old-hit\n',
            '已消费审计历史也必须进回滚快照',
        );
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('可以恢复到空目录（灾难恢复主用例）', async () => {
    const source = await seedRoot();
    const target = await mkdtemp(join(tmpdir(), 'dsh-fix-hits-empty-'));
    try {
        const config = resolveConfig();
        const backup = await createBackup(source, { now: NOW, runId: 'backup-2' }, config);
        const result = await restoreBackup(target, backup.dir, { now: NOW, runId: 'restore-2', config });
        assert.ok(result.restored.includes('INDEX.md'));
        assert.ok(result.restored.includes('hits/.receipts.json') || existsSync(join(target, 'hits')));
        assert.equal(
            (await readFile(join(target, 'INDEX.md'), 'utf8')).includes('m-aaa00000001'),
            true,
            '恢复后目录里应是备份时点的内容',
        );
    }
    finally {
        await rm(source, { recursive: true, force: true });
        await rm(target, { recursive: true, force: true });
    }
});