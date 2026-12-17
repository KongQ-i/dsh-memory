/**
 * 代码审查回归：宿主路由安全、备份时点/只读预览、启动恢复门闩、整合阈值接线与迁移外观双写。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply, CONFIG_PATH, STATUS_PATH } from '../dist/plugin/host.js';
import { createMemoryTools } from '../dist/plugin/tools.js';
import { resolveConfig } from '../dist/config.js';
import { hashContent } from '../dist/core/journal.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { createBackup, restoreBackup, verifyBackup } from '../dist/storage/backup.js';
import { prepareTransaction } from '../dist/storage/transaction.js';
import { acquireLock, releaseLock } from '../dist/storage/lock.js';

const NOW = '2026-12-10T10:00:00.000Z';
const HOUR = '2026-12-07T10:00:00.000Z';

function makeContext(services = {}) {
    const routes = new Map();
    const disposers = [];
    const ctx = {
        effect(fn) {
            const dispose = fn();
            if (typeof dispose === 'function') disposers.push(dispose);
            return dispose;
        },
        on() { return () => {}; },
        get(name) { return services[name]; },
        fiber: { entry: { config: {} } },
        webServer: {
            register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
        },
    };
    return { ctx, routes, disposers };
}
function makeResponse() {
    return {
        statusCode: 0, body: '',
        writeHead(code) { this.statusCode = code; },
        end(body) { this.body = body ?? ''; },
        get json() { return JSON.parse(this.body); },
    };
}
function post(body, headers = {}) {
    return {
        method: 'POST',
        headers: { host: '127.0.0.1:62918', ...headers },
        [Symbol.asyncIterator]: async function* () { yield JSON.stringify(body); },
    };
}
async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function boot(root, overrides = {}, services = {}) {
    const context = makeContext(services);
    apply(context.ctx, {
        memory_root: root,
        allow_unsafe_root: true,
        auto_archive: false,
        auto_import: false,
        auto_recall: false,
        auto_extract: false,
        ...overrides,
    });
    return context;
}
function dispose(context) {
    for (const d of [...context.disposers].reverse()) {
        try { d(); } catch { /* ignore */ }
    }
    context.disposers.length = 0;
}
async function waitFor(check, label, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        let ok = false;
        try { ok = await check(); } catch { ok = false; }
        if (ok) return;
        if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}
async function readOrNull(path) {
    try { return await readFile(path, 'utf8'); }
    catch { return null; }
}
function indexEntry(id, topic, summary, extra = {}) {
    return {
        id, file: 'facts.md', zone: 'hot', tags: ['t1', 't2', 't3'],
        lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
        fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic, summary, ...extra,
    };
}
function bodyOf(id, topic, value) {
    return {
        id, key: topic, value, reason: '', tags: ['t1', 't2', 't3'],
        eventAt: null, observedAt: NOW, updatedAt: NOW,
    };
}
async function seedLibrary(root) {
    await mkdir(root, { recursive: true });
    const entry = indexEntry('m-aaa00000001', '备份时点', '备份时的内容');
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable([entry]), 'utf8');
    await writeFile(join(root, 'facts.md'), `${serializeBodyLine(bodyOf(entry.id, entry.topic, entry.summary))}\n`, 'utf8');
    return { entry };
}

test('GET /status resource 也要同源校验：跨源/rebinding 403，同源正常', async () => {
    const root = await workdir('dsh-review-status-origin-');
    try {
        await seedLibrary(root);
        const context = boot(root);
        const status = context.routes.get(STATUS_PATH);
        assert.ok(status && typeof status.resource === 'function', '/status 必须以 resource 注册');
        const url = 'http://127.0.0.1:62918/plugins/dsh-memory/status';

        const same = await status.resource(new Request(url, {
            headers: { host: '127.0.0.1:62918', origin: 'http://127.0.0.1:62918' },
        }));
        assert.equal(same.status, 200);
        const sameJson = await same.json();
        assert.equal(sameJson.root, root);
        assert.ok(Array.isArray(sameJson.entries));
        assert.equal(sameJson.problem, undefined);

        // Electron/本机另一端口页面（Origin 回环）仍放行；无 Origin 的本机调用也放行。
        const local = await status.resource(new Request(url, {
            headers: { host: '127.0.0.1:62918', origin: 'http://localhost:5173' },
        }));
        assert.equal(local.status, 200);
        const plain = await status.resource(new Request(url, { headers: { host: 'localhost:62918' } }));
        assert.equal(plain.status, 200);

        const denied = [
            ['跨源 Origin', { host: '127.0.0.1:62918', origin: 'http://evil.example' }],
            ['DNS rebinding（Host 与 Origin 同为 evil）', { host: 'evil.example:62918', origin: 'http://evil.example:62918' }],
            ['外部 Host + 无 Origin', { host: 'evil.example' }],
            ['Origin: null', { host: '127.0.0.1:62918', origin: 'null' }],
            ['file 源', { host: '127.0.0.1:62918', origin: 'file:///C:/x.html' }],
        ];
        for (const [label, headers] of denied) {
            const res = await status.resource(new Request(url, { headers }));
            assert.equal(res.status, 403, `${label} 必须 403`);
            const text = await res.text();
            const json = JSON.parse(text);
            assert.equal(json.ok, false);
            assert.match(json.problem, /拒绝跨源请求/);
            assert.ok(!text.includes(root), `${label} 的 403 响应不得泄漏 root`);
            assert.ok(!text.includes('indexPath'), `${label} 的 403 响应不得泄漏 indexPath`);
            assert.ok(!text.includes('entries'), `${label} 的 403 响应不得泄漏 entries`);
            assert.ok(!text.includes('inbox'), `${label} 的 403 响应不得泄漏 inbox`);
        }

        // 缺失 request（既有测试/内部直调）沿用 isSameOrigin 的缺失 Host 容忍。
        const legacy = await status.resource();
        assert.equal(legacy.status, 200);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('restoreBackup 回到备份时点：清除备份后新增的受管文件、保留未受管文件与备份目录，并把它们纳入回滚快照', async () => {
    const root = await workdir('dsh-review-restore-point-');
    try {
        const config = resolveConfig();
        await seedLibrary(root);
        const oldFacts = await readFile(join(root, 'facts.md'), 'utf8');
        await mkdir(join(root, 'hits'), { recursive: true });
        await writeFile(join(root, 'hits', '.receipts.json'), '{"old":true}\n', 'utf8');
        await writeFile(join(root, 'notes.txt'), '用户自己的笔记', 'utf8');
        await mkdir(join(root, 'custom'), { recursive: true });
        await writeFile(join(root, 'custom', 'keep.txt'), '未受管文件', 'utf8');

        const backup = await createBackup(root, { now: NOW, runId: 'backup-point', label: 'snap-point' }, config);
        for (const absent of ['pending.md', 'faded.md', 'reconcile.log', 'cursor.json', '.quota.json']) {
            assert.equal(Object.hasOwn(backup.manifest.files, absent), false, `${absent} 备份时点不存在`);
        }

        // 备份之后新增/改写这些状态。
        const newPending = '# pending\n\n备份之后新增的候选\n';
        const newFacts = `${oldFacts}${serializeBodyLine(bodyOf('m-bbb00000001', '新增的', '备份之后新增'))}\n`;
        await writeFile(join(root, 'pending.md'), newPending, 'utf8');
        await writeFile(join(root, 'facts.md'), newFacts, 'utf8');
        await writeFile(join(root, 'faded.md'), '# faded 新增\n', 'utf8');
        await writeFile(join(root, 'reconcile.log'), '备份之后的对账日志\n', 'utf8');
        await writeFile(join(root, 'cursor.json'), '{"last_hour":"2026-12-10T09:00:00.000Z"}\n', 'utf8');
        await writeFile(join(root, '.quota.json'), '["2026-12-10T10:00:00.000Z"]\n', 'utf8');
        await writeFile(join(root, 'hits', '.receipts.json'), '{"new":true}\n', 'utf8');
        await mkdir(join(root, 'hits', 'sessionA'), { recursive: true });
        await writeFile(join(root, 'hits', 'sessionA', 'hit.log'), 'hit\n', 'utf8');
        await writeFile(join(root, '.ui.json'), '{"theme":"linear"}', 'utf8');
        await writeFile(join(root, 'backups', 'untouched.txt'), '同目录下的其他备份内容', 'utf8');

        const result = await restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-point', config });
        assert.ok(result.restored.includes('INDEX.md'));
        assert.ok(result.restored.includes('facts.md'));
        assert.ok(!result.restored.some(name => name.startsWith('.txn/')));

        for (const absent of ['pending.md', 'faded.md', 'reconcile.log', 'cursor.json', '.quota.json']) {
            assert.equal(existsSync(join(root, absent)), false, `${absent} 备份时点不存在，恢复后不得残留`);
        }
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), oldFacts, '正文回到备份时点，不保留备份后新增行');
        assert.equal(await readFile(join(root, 'hits', '.receipts.json'), 'utf8'), '{"old":true}\n', 'receipts 回到备份时点');

        // 未受管文件、外观文件、hits 目录与备份目录都不能被清掉。
        assert.equal(await readFile(join(root, 'notes.txt'), 'utf8'), '用户自己的笔记');
        assert.equal(await readFile(join(root, 'custom', 'keep.txt'), 'utf8'), '未受管文件');
        assert.equal(await readFile(join(root, '.ui.json'), 'utf8'), '{"theme":"linear"}');
        assert.equal(await readFile(join(root, 'backups', 'untouched.txt'), 'utf8'), '同目录下的其他备份内容');
        assert.equal(existsSync(backup.dir), true, '备份目录本身必须保留');
        assert.equal(existsSync(join(backup.dir, 'manifest.json')), true);
        assert.equal(existsSync(join(root, 'hits')), true, 'hits 目录必须保留');

        // 备份后新增的受管文件必须进回滚快照，且内容完整。
        const rollbackManifest = JSON.parse(await readFile(join(result.rollbackDir, 'manifest.json'), 'utf8'));
        assert.equal(typeof rollbackManifest.files['pending.md'], 'string', '回滚 manifest 必须收录新增 pending.md');
        assert.equal(await readFile(join(result.rollbackDir, 'pending.md'), 'utf8'), newPending);
        assert.equal(await readFile(join(result.rollbackDir, 'faded.md'), 'utf8'), '# faded 新增\n');
        assert.equal(await readFile(join(result.rollbackDir, 'reconcile.log'), 'utf8'), '备份之后的对账日志\n');
        assert.equal(await readFile(join(result.rollbackDir, 'facts.md'), 'utf8'), newFacts, '回滚快照保存的是恢复前的正文');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('memory_restore 预览（dry_run/未确认）复用只读校验：损坏备份必须失败且不写盘', async () => {
    const root = await workdir('dsh-review-restore-verify-');
    try {
        const config = resolveConfig();
        await seedLibrary(root);
        const backup = await createBackup(root, { now: NOW, runId: 'backup-dry', label: 'snap-dry' }, config);
        await writeFile(join(root, 'INDEX.md'), 'AFTER-BACKUP\n', 'utf8');
        await writeFile(join(root, 'facts.md'), 'AFTER-BACKUP-FACTS\n', 'utf8');
        // 篡改备份内容：哈希与 manifest 不符。
        await writeFile(join(backup.dir, 'facts.md'), 'TAMPERED\n', 'utf8');
        const backupsBefore = (await readdir(join(root, 'backups'))).sort();

        await assert.rejects(() => verifyBackup(backup.dir), /校验失败/);
        const tools = Object.fromEntries(createMemoryTools(root, config).map(tool => [tool.name, tool]));
        await assert.rejects(
            () => tools.memory_restore.execute({ label: 'snap-dry', dry_run: true }),
            /校验失败/,
            'dry_run 预览必须校验哈希',
        );
        await assert.rejects(
            () => tools.memory_restore.execute({ label: 'snap-dry' }),
            /校验失败/,
            '未确认预览同样必须校验哈希',
        );
        await assert.rejects(
            () => restoreBackup(root, backup.dir, { now: NOW, runId: 'restore-dry', config }),
            /校验失败/,
            '真正恢复共用同一套校验',
        );

        assert.equal(await readFile(join(root, 'INDEX.md'), 'utf8'), 'AFTER-BACKUP\n', '校验失败不得改动记忆库');
        assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), 'AFTER-BACKUP-FACTS\n');
        assert.equal(existsSync(join(root, 'restore.log')), false, '预览失败不得写 restore.log');
        assert.deepEqual((await readdir(join(root, 'backups'))).sort(), backupsBefore, '失败不得创建回滚快照');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('verifyBackup 覆盖缺失文件、大小上限与路径越界', async () => {
    const root = await workdir('dsh-review-verify-limits-');
    try {
        const config = resolveConfig();
        await seedLibrary(root);
        const backup = await createBackup(root, { now: NOW, runId: 'backup-limits', label: 'snap-limits' }, config);
        const tools = Object.fromEntries(createMemoryTools(root, config).map(tool => [tool.name, tool]));

        // 超限文件：即使哈希与 manifest 一致也必须被大小上限拒绝。
        const huge = 'a'.repeat(8 * 1024 * 1024 + 1);
        await writeFile(join(backup.dir, 'facts.md'), huge, 'utf8');
        const manifestPath = join(backup.dir, 'manifest.json');
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
        manifest.files['facts.md'] = createHash('sha256').update(huge, 'utf8').digest('hex');
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        await assert.rejects(() => verifyBackup(backup.dir), /超过大小上限/);
        await assert.rejects(
            () => tools.memory_restore.execute({ label: 'snap-limits', dry_run: true }),
            /超过大小上限/,
        );

        // 缺失文件。
        await rm(join(backup.dir, 'facts.md'));
        await assert.rejects(() => verifyBackup(backup.dir), /ENOENT/);
        await assert.rejects(
            () => tools.memory_restore.execute({ label: 'snap-limits' }),
            /ENOENT/,
        );

        // 路径越界：预览同样经过 parseManifest 的路径校验。
        manifest.files = { '../escape.md': 'a'.repeat(64) };
        await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        await assert.rejects(() => verifyBackup(backup.dir), /路径越界/);
        await assert.rejects(
            () => tools.memory_restore.execute({ label: 'snap-limits', dry_run: true }),
            /路径越界/,
        );
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

async function seedConsolidate(root) {
    await mkdir(root, { recursive: true });
    const first = indexEntry('m-aaa00000001', '记忆插件配置', '记忆插件的配置项保存在本地');
    const second = indexEntry('m-bbb00000001', '记忆插件配置项', '记忆插件的配置项保存在本地');
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable([first, second]), 'utf8');
    await writeFile(
        join(root, 'facts.md'),
        `${serializeBodyLine(bodyOf(first.id, first.topic, first.summary))}\n${serializeBodyLine(bodyOf(second.id, second.topic, second.summary))}\n`,
        'utf8',
    );
}
async function waitConsolidate(root) {
    await waitFor(async () => {
        const text = await readOrNull(join(root, '.consolidate.json'));
        return text !== null && JSON.parse(text).attemptedAt !== undefined;
    }, `${root} 整合完成`);
}

test('host 把 effective.consolidate_threshold 传给 consolidateOnFirstRun（默认/自定义生效）', async () => {
    const highRoot = await workdir('dsh-review-threshold-high-');
    const lowRoot = await workdir('dsh-review-threshold-low-');
    try {
        await seedConsolidate(highRoot);
        const high = boot(highRoot, { consolidate_threshold: 0.999 });
        try {
            await waitConsolidate(highRoot);
            const highIndex = await readFile(join(highRoot, 'INDEX.md'), 'utf8');
            assert.ok(highIndex.includes('m-aaa00000001') && highIndex.includes('m-bbb00000001'),
                '阈值 0.999 时这对条目不应被合并（旧实现传默认 0.58 会合并）');
            const highLog = await readFile(join(highRoot, '.debug.log'), 'utf8');
            assert.match(highLog, /"threshold":0\.999/);
        }
        finally {
            dispose(high);
        }

        await seedConsolidate(lowRoot);
        const low = boot(lowRoot, { consolidate_threshold: 0.01 });
        try {
            await waitConsolidate(lowRoot);
            const lowIndex = await readFile(join(lowRoot, 'INDEX.md'), 'utf8');
            assert.ok(!lowIndex.includes('m-bbb00000001'), '阈值 0.01 时相近条目应被合并');
            const marker = JSON.parse(await readFile(join(lowRoot, '.consolidate.json'), 'utf8'));
            assert.ok(marker.merged >= 1, '整合统计应记录实际合并数');
            const lowLog = await readFile(join(lowRoot, '.debug.log'), 'utf8');
            assert.match(lowLog, /"threshold":0\.01/);
        }
        finally {
            dispose(low);
        }
    }
    finally {
        await rm(highRoot, { recursive: true, force: true });
        await rm(lowRoot, { recursive: true, force: true });
    }
});

async function seedPendingTxn(root, content = 'recovered\n') {
    await mkdir(root, { recursive: true });
    return prepareTransaction(root, {
        runId: 'crash-host-1', hour: HOUR, archiveVersion: '1',
        operations: [{
            sequence: 1, phase: 'body', target: 'facts.md',
            beforeHash: hashContent(null), afterHash: hashContent(content), payload: content,
        }],
    });
}
async function holdExternalLock(root) {
    const now = new Date().toISOString();
    const lockDir = join(root, '.lock');
    const result = await acquireLock(lockDir, {
        runId: 'external-holder', pid: process.pid, acquiredAt: now, heartbeatAt: now,
    }, now, 90);
    assert.equal(result.ok, true, '测试应能先持有归档锁');
    return lockDir;
}

test('auto_archive:false 启动恢复持归档锁并记录失败日志，释放锁后能恢复', async () => {
    const root = await workdir('dsh-review-startup-lock-');
    try {
        await seedPendingTxn(root);
        const lockDir = await holdExternalLock(root);
        const first = boot(root);
        try {
            await waitFor(async () => {
                const log = await readOrNull(join(root, '.debug.log'));
                return log !== null && log.includes('事务恢复失败');
            }, '恢复失败日志');
            const log = await readFile(join(root, '.debug.log'), 'utf8');
            assert.match(log, /归档锁被其他进程持有/, '失败原因必须写进日志，不能静默吞错');
            assert.equal(await readOrNull(join(root, 'facts.md')), null, '未拿到锁时不能恢复、不能写盘');
            const pending = await readdir(join(root, '.txn'));
            assert.ok(pending.length > 0, '未拿到锁时事务日志必须保留');
        }
        finally {
            dispose(first);
        }
        assert.equal(await releaseLock(lockDir, 'external-holder'), true);

        const second = boot(root);
        try {
            await waitFor(async () => (await readOrNull(join(root, 'facts.md'))) === 'recovered\n', '锁释放后恢复');
            await waitFor(async () => {
                const log = await readOrNull(join(root, '.debug.log'));
                return log !== null && log.includes('启动事务恢复完成');
            }, '恢复完成日志');
            assert.deepEqual(await readdir(join(root, '.txn')).catch(() => []), []);
            const log = await readFile(join(root, '.debug.log'), 'utf8');
            assert.match(log, /启动事务恢复完成/);
        }
        finally {
            dispose(second);
        }
    }
    finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('启动门闩：恢复进行中调用模型工具会等恢复完成后再执行，不撞锁也不丢恢复结果', async () => {
    const root = await workdir('dsh-review-startup-gate-');
    try {
        // 恢复把 reconcile.log 写成 "recovered-log"；随后工具写入必须保留它，证明写入排在恢复之后。
        await prepareTransaction(root, {
            runId: 'crash-host-gate', hour: HOUR, archiveVersion: '1',
            operations: [{
                sequence: 1, phase: 'report', target: 'reconcile.log',
                beforeHash: hashContent(null), afterHash: hashContent('recovered-log\n'), payload: 'recovered-log\n',
            }],
        });
        const registered = new Map();
        const toolsService = {
            register(definition) {
                registered.set(definition.name, definition);
                return () => registered.delete(definition.name);
            },
        };
        const context = boot(root, {}, { tools: toolsService });
        try {
            const remember = registered.get('memory_remember');
            assert.ok(remember, 'memory_remember 必须注册');
            // 不等待任何恢复信号，apply 返回后立即调用工具（与启动恢复并发）。
            const outcome = await remember.execute({
                key: '门闩后的写入', value: '恢复完成后再写', tags: ['a', 'b', 'c'],
            }, { signal: new AbortController().signal });
            assert.equal(outcome.kind, 'created');
            const facts = await readFile(join(root, 'facts.md'), 'utf8');
            assert.ok(facts.includes('门闩后的写入'), '工具写入必须在恢复之后完成');
            const reconcile = await readFile(join(root, 'reconcile.log'), 'utf8');
            assert.ok(reconcile.includes('recovered-log'), '恢复写入的 reconcile.log 必须在工具写入后保留');
            assert.equal(existsSync(join(root, 'INDEX.md')), true, '恢复后的工具写入应正常提交');
            assert.deepEqual(await readdir(join(root, '.txn')).catch(() => []), []);
            const log = await readFile(join(root, '.debug.log'), 'utf8');
            assert.match(log, /启动事务恢复完成/);
        }
        finally {
            dispose(context);
        }
    }
    finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('默认 auto_archive:true 路径的启动恢复同样持锁：锁被占用时不绕过锁写盘并留痕', async () => {
    const root = await workdir('dsh-review-startup-archive-');
    try {
        await seedPendingTxn(root, 'recovered-by-scheduler\n');
        const lockDir = await holdExternalLock(root);
        const context = boot(root, { auto_archive: true });
        try {
            await waitFor(async () => {
                const log = await readOrNull(join(root, '.debug.log'));
                return log !== null && log.includes('事务恢复失败') && log.includes('归档锁被其他进程持有');
            }, '调度器恢复失败日志');
            assert.equal(await readOrNull(join(root, 'facts.md')), null, '锁被外部持有时调度器恢复不得写盘');
            const pending = await readdir(join(root, '.txn'));
            assert.ok(pending.length > 0);
        }
        finally {
            dispose(context);
            await releaseLock(lockDir, 'external-holder');
        }
    }
    finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('面板迁移 memory_root 时 .ui.json 同步写到目标库，并保留两侧未知字段', async () => {
    const base = await workdir('dsh-review-ui-migrate-');
    try {
        // 1) 切换到已有库：目标库也必须拿到同一份新外观。
        const oldRoot = join(base, 'old');
        const existing = join(base, 'existing');
        await seedLibrary(oldRoot);
        await writeFile(join(oldRoot, '.ui.json'), JSON.stringify({ theme: 'paper', futureFlag: 'old-keep' }), 'utf8');
        await seedLibrary(existing);
        await writeFile(join(existing, '.ui.json'), JSON.stringify({ theme: 'paper', futureFlag: 'target-keep', nested: { a: 1 } }), 'utf8');

        let context = boot(oldRoot, {}, { configEditor: { edit: async () => {} } });
        const res = makeResponse();
        await context.routes.get(CONFIG_PATH).handler(post({
            memory_root: existing, theme: 'linear', nebula_opacity: 0.7, nebula_bg: false,
        }), res);
        assert.equal(res.statusCode, 200, res.body);
        assert.equal(res.json.ok, true);
        assert.equal(res.json.migration.kind, 'existing');
        const targetUi = JSON.parse(await readFile(join(existing, '.ui.json'), 'utf8'));
        assert.equal(targetUi.theme, 'linear', '目标已有库必须同步得到新主题');
        assert.equal(targetUi.nebulaOpacity, 0.7);
        assert.equal(targetUi.nebula, false);
        assert.equal(targetUi.futureFlag, 'target-keep', '目标库未知字段不能被覆盖');
        assert.deepEqual(targetUi.nested, { a: 1 });
        assert.match(await readFile(join(existing, '.settings.json'), 'utf8'), /"memory_root"/);
        const oldUi = JSON.parse(await readFile(join(oldRoot, '.ui.json'), 'utf8'));
        assert.equal(oldUi.theme, 'linear', '旧库也保留同一份外观（原目录作为备份）');
        assert.equal(oldUi.futureFlag, 'old-keep');
        dispose(context);

        // 2) 迁移到空目录：复制后再双写，目标库同样落到新外观。
        const oldRoot2 = join(base, 'old2');
        const fresh = join(base, 'fresh');
        await seedLibrary(oldRoot2);
        await writeFile(join(oldRoot2, '.ui.json'), JSON.stringify({ theme: 'paper', futureFlag: 'copy-keep' }), 'utf8');
        context = boot(oldRoot2, {}, { configEditor: { edit: async () => {} } });
        const res2 = makeResponse();
        await context.routes.get(CONFIG_PATH).handler(post({ memory_root: fresh, theme: 'raycast' }), res2);
        assert.equal(res2.statusCode, 200, res2.body);
        assert.equal(res2.json.migration.kind, 'migrated');
        const freshUi = JSON.parse(await readFile(join(fresh, '.ui.json'), 'utf8'));
        assert.equal(freshUi.theme, 'raycast', '迁移出的新库必须带新主题');
        assert.equal(freshUi.futureFlag, 'copy-keep');
        const oldUi2 = JSON.parse(await readFile(join(oldRoot2, '.ui.json'), 'utf8'));
        assert.equal(oldUi2.theme, 'raycast');
        dispose(context);
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('迁移时目标库 .ui.json 写失败：返回 400，旧库外观与行为配置都不落盘（不产生分叉）', async () => {
    const base = await workdir('dsh-review-ui-target-fail-');
    try {
        const oldRoot = join(base, 'old');
        const target = join(base, 'target');
        await seedLibrary(oldRoot);
        const originalOldUi = JSON.stringify({ theme: 'paper', futureFlag: 'old-keep' });
        await writeFile(join(oldRoot, '.ui.json'), originalOldUi, 'utf8');
        await seedLibrary(target);
        // 让目标库的 .ui.json 写入必然失败（同名路径是目录）。
        await mkdir(join(target, '.ui.json'), { recursive: true });
        await writeFile(join(target, '.ui.json', 'blocker'), 'x', 'utf8');

        const context = boot(oldRoot, {}, { configEditor: { edit: async () => {} } });
        try {
            const res = makeResponse();
            await context.routes.get(CONFIG_PATH).handler(post({ memory_root: target, theme: 'linear' }), res);
            assert.equal(res.statusCode, 400, res.body);
            assert.equal(res.json.ok, false);
            assert.match(res.json.problem, /外观配置写入失败/);
            assert.equal(await readFile(join(oldRoot, '.ui.json'), 'utf8'), originalOldUi, '目标失败时旧库外观必须保持请求前状态');
            assert.equal(existsSync(join(oldRoot, '.settings.json')), false, '目标失败时行为配置不得落盘');
            assert.equal(existsSync(join(target, '.settings.json')), false);
            assert.equal((await readdir(join(target, '.ui.json'))).includes('blocker'), true, '目标原有内容不能被破坏');
        }
        finally {
            dispose(context);
        }
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('迁移时旧库 .ui.json 写失败：已写入的目标库外观回滚到请求前状态', async () => {
    const base = await workdir('dsh-review-ui-old-fail-');
    try {
        const oldRoot = join(base, 'old');
        const target = join(base, 'target');
        await seedLibrary(oldRoot);
        // 让旧库的 .ui.json 写入必然失败（同名路径是目录）。
        await mkdir(join(oldRoot, '.ui.json'), { recursive: true });
        await writeFile(join(oldRoot, '.ui.json', 'blocker'), 'old-blocker', 'utf8');
        await seedLibrary(target);
        const originalTargetUi = JSON.stringify({ theme: 'paper', nebulaOpacity: 0.4, futureFlag: 'target-keep' });
        await writeFile(join(target, '.ui.json'), originalTargetUi, 'utf8');

        const context = boot(oldRoot, {}, { configEditor: { edit: async () => {} } });
        try {
            const res = makeResponse();
            await context.routes.get(CONFIG_PATH).handler(post({ memory_root: target, theme: 'linear' }), res);
            assert.equal(res.statusCode, 400, res.body);
            assert.equal(res.json.ok, false);
            assert.match(res.json.problem, /外观配置写入失败/);
            assert.equal(await readFile(join(target, '.ui.json'), 'utf8'), originalTargetUi, '旧库失败时已写目标外观必须回滚');
            assert.equal(existsSync(join(oldRoot, '.settings.json')), false, '外观失败时行为配置不得落盘');
            assert.equal(existsSync(join(target, '.settings.json')), false);
            assert.equal((await readdir(join(oldRoot, '.ui.json'))).includes('blocker'), true);
        }
        finally {
            dispose(context);
        }
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});
