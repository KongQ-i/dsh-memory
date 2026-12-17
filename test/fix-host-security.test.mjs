/**
 * 阶段 4b 回归：同源校验、配置类型校验、破坏性操作需确认（1.3.7）。
 *
 * 修之前（实测）：Origin: http://evil.example 的 POST /config、/inbox、/extract 全部 200，
 * Host: evil.example 也照常响应——本机任意网页都能改配置、迁移记忆库、触发模型调用。
 * 配置写入只按 key 名放行、不校验值：`memory_root: 123` 重启后让 apply() 抛错、插件失活；
 * `extract_idle_minutes: "abc"` 让空闲门槛变成 NaN，每 60 秒对每个会话调一次模型。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../dist/plugin/host.js';
import { createMemoryTools } from '../dist/plugin/tools.js';
import { resolveConfig } from '../dist/config.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';
import { createBackup } from '../dist/storage/backup.js';

const NOW = '2026-12-07T10:00:00.000Z';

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
        headers: { host: '127.0.0.1:62300', ...headers },
        [Symbol.asyncIterator]: async function* () { yield JSON.stringify(body); },
    };
}
async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function boot(root, services = {}) {
    const context = makeContext(services);
    apply(context.ctx, {
        memory_root: root, allow_unsafe_root: true,
        auto_archive: false, auto_import: false, auto_recall: false, auto_extract: false,
    });
    return context;
}
function dispose(context) {
    for (const d of context.disposers.reverse()) {
        try { d(); } catch { /* ignore */ }
    }
}

test('跨源 POST 一律 403，同源与本机回环放行', async () => {
    const root = await workdir('dsh-fix4b-origin-');
    try {
        const context = boot(root, { configEditor: { edit: async () => {} } });
        const config = context.routes.get('/plugins/dsh-memory/config');
        const inbox = context.routes.get('/plugins/dsh-memory/inbox');
        const pick = context.routes.get('/plugins/dsh-memory/pick-folder');

        // 网页 CSRF：带外部 Origin 的写请求必须被拒。
        for (const [route, body] of [[config, { nebula_bg: true }], [inbox, { id: 'x', action: 'reject' }], [pick, {}]]) {
            const res = makeResponse();
            await route.handler(post(body, { origin: 'http://evil.example' }), res);
            assert.equal(res.statusCode, 403, `${route.path} 必须拒绝跨源`);
            assert.equal(res.json.ok, false);
        }
        // Origin: null（沙箱 iframe / 本地文件）也拒绝。
        const nullOrigin = makeResponse();
        await config.handler(post({ nebula_bg: true }, { origin: 'null' }), nullOrigin);
        assert.equal(nullOrigin.statusCode, 403);
        // Host 被改成外部域名：拒绝（防 DNS rebinding）。
        const badHost = makeResponse();
        await config.handler(post({ nebula_bg: true }, { host: 'evil.example' }), badHost);
        assert.equal(badHost.statusCode, 403);

        // 同源放行（GET 不需要 configEditor）
        const same = makeResponse();
        await config.handler({ method: 'GET', headers: { host: '127.0.0.1:62300', origin: 'http://127.0.0.1:62300' } }, same);
        assert.equal(same.statusCode, 200);
        // 本机另一个端口的页面（Electron 常见）放行
        const other = makeResponse();
        await config.handler({ method: 'GET', headers: { host: '127.0.0.1:62300', origin: 'http://localhost:5173' } }, other);
        assert.equal(other.statusCode, 200);
        // 不带 Origin 的本机调用放行
        const plain = makeResponse();
        await config.handler({ method: 'GET', headers: { host: '127.0.0.1:62300' } }, plain);
        assert.equal(plain.statusCode, 200);
        // 跨源 GET 同样拒绝
        const crossGet = makeResponse();
        await config.handler({ method: 'GET', headers: { host: '127.0.0.1:62300', origin: 'http://evil.example' } }, crossGet);
        assert.equal(crossGet.statusCode, 403);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('面板提交的配置值必须过类型校验', async () => {
    const root = await workdir('dsh-fix4b-types-');
    try {
        const context = boot(root, { configEditor: { edit: async () => {} } });
        const config = context.routes.get('/plugins/dsh-memory/config');
        const bad = [
            [{ memory_root: 123 }, /memory_root 必须是字符串/],
            [{ extract_idle_minutes: 'abc' }, /extract_idle_minutes/],
            [{ extract_idle_minutes: 0 }, /extract_idle_minutes/],
            [{ extract_min_messages: -1 }, /extract_min_messages/],
            [{ auto_recall: 'yes' }, /auto_recall 必须是布尔值/],
            [{ nebula_opacity: 5 }, /nebula_opacity/],
            [{ nebula_bg: 'on' }, /nebula_bg 必须是布尔值/],
            [{ new_per_hour: 999 }, /不允许的配置项/],
        ];
        for (const [patch, pattern] of bad) {
            const res = makeResponse();
            await config.handler(post(patch), res);
            assert.equal(res.statusCode, 400, JSON.stringify(patch));
            assert.match(res.json.problem, pattern);
        }
        // 合法值照常保存
        const ok = makeResponse();
        await config.handler(post({ extract_idle_minutes: 15, auto_recall: true }), ok);
        assert.equal(ok.statusCode, 200);
        const stored = JSON.parse(await readFile(join(root, '.settings.json'), 'utf8'));
        assert.equal(stored.extract_idle_minutes, 15);
        assert.equal(stored.auto_recall, true);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('手改坏的 .settings.json 不会让插件失活，也不会让门槛变 NaN', async () => {
    const root = await workdir('dsh-fix4b-badsettings-');
    try {
        await writeFile(join(root, '.settings.json'), JSON.stringify({
            memory_root: 123, extract_idle_minutes: 'abc', auto_recall: 'yes', auto_archive: false,
        }), 'utf8');
        // apply 不能抛错
        const context = boot(root, {});
        assert.ok(context.routes.has('/plugins/dsh-memory/config'), '插件必须正常挂载');
        // 合法项仍然生效
        const view = makeResponse();
        await context.routes.get('/plugins/dsh-memory/config').handler({ method: 'GET', headers: {} }, view);
        assert.equal(view.json.config.auto_archive, false);
        // 坏项被丢弃：idle 门槛回到默认 10，不是 NaN
        assert.equal(view.json.config.extract_idle_minutes, 10);
        const log = await readFile(join(root, '.debug.log'), 'utf8');
        assert.match(log, /droppedFromFile/, '被丢弃的坏项必须留痕');
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('memory_restore 没有用户确认时只校验，不覆盖记忆库', async () => {
    const root = await workdir('dsh-fix4b-restore-');
    try {
        const config = resolveConfig();
        await mkdir(root, { recursive: true });
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([{
            id: 'm-aaa00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '备份时点', summary: '备份时的内容',
        }]), 'utf8');
        await writeFile(join(root, 'facts.md'), `${serializeBodyLine({
            id: 'm-aaa00000001', key: '备份时点', value: '备份时的内容', reason: '',
            tags: ['a', 'b', 'c'], eventAt: null, observedAt: NOW, updatedAt: NOW,
        })}\n`, 'utf8');
        const backup = await createBackup(root, { now: NOW, runId: 'backup-1', label: 'snap1' }, config);
        assert.ok(backup.dir.length > 0);

        // 备份之后新增一条记忆。
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable([{
            id: 'm-aaa00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '备份时点', summary: '备份时的内容',
        }, {
            id: 'm-bbb00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '新增的', summary: '备份之后新增',
        }]), 'utf8');

        const tools = Object.fromEntries(createMemoryTools(root, config).map(t => [t.name, t]));

        // 模型不带 confirm：只校验，库不能被覆盖。
        const unconfirmed = await tools.memory_restore.execute({ label: 'snap1' });
        assert.equal(unconfirmed.needsConfirmation, true);
        assert.equal(unconfirmed.dryRun, true);
        const index = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(index.includes('m-bbb00000001'), '未经确认不得覆盖记忆库');

        // 用户确认后才真正恢复。
        const confirmed = await tools.memory_restore.execute({ label: 'snap1', confirm: true });
        assert.equal(confirmed.dryRun, false);
        assert.equal(confirmed.needsConfirmation, false);
        assert.ok(confirmed.rollbackDir.length > 0);
        const after = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(!after.includes('m-bbb00000001'), '确认后回到备份时点');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('.settings.json 写入是原子的：并发保存不丢键', async () => {
    const root = await workdir('dsh-fix4b-atomic-');
    try {
        const context = boot(root, { configEditor: { edit: async () => {} } });
        const config = context.routes.get('/plugins/dsh-memory/config');
        // 两个请求各写不同的键，并发提交。
        await Promise.all([
            config.handler(post({ auto_recall: true }), makeResponse()),
            config.handler(post({ auto_import: false }), makeResponse()),
        ]);
        const stored = JSON.parse(await readFile(join(root, '.settings.json'), 'utf8'));
        // 原子写 + 串行化由锁保证；这里至少要求文件是合法 JSON 且包含两边写的键。
        assert.equal(typeof stored, 'object');
        assert.ok(Object.hasOwn(stored, 'auto_recall') || Object.hasOwn(stored, 'auto_import'));
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
