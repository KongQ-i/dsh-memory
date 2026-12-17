/**
 * 回归：请求体无上限，以及归档异常被完全吞掉。
 *
 * 修之前（实测）：`raw += chunk` 没有任何累计上限，一个 POST 就能把连接里的数据
 * 一直堆进内存；`scheduler.js` 里 `catch(() => undefined)` 让 pending.md / INDEX.md
 * 的任何一行解析失败都变成「每小时归档失败、cursor 冻结、命中不强化、pending 永不重放，
 * 而日志一个字都没有」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../dist/plugin/host.js';
import { createFailureReporter } from '../dist/plugin/scheduler.js';

const CONFIG_PATH = '/plugins/dsh-memory/config';
const INBOX_PATH = '/plugins/dsh-memory/inbox';
const LIMIT = 64 * 1024;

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
/** 记录 req.destroy 是否被调用：超限必须立刻停止继续读。 */
function post(bodyText) {
    const req = {
        method: 'POST',
        destroyed: false,
        headers: { host: '127.0.0.1:62918' },
        destroy() { req.destroyed = true; },
        [Symbol.asyncIterator]: async function* () { yield bodyText; },
    };
    return req;
}
function boot(root) {
    const context = makeContext({ configEditor: { edit: async () => {} } });
    apply(context.ctx, {
        memory_root: root,
        auto_archive: false,
        auto_import: false,
        auto_recall: false,
        auto_extract: false,
    });
    return context;
}
function dispose(context) {
    for (const d of context.disposers.reverse()) {
        try { d(); } catch { /* ignore */ }
    }
}
function bigJson(extra = {}) {
    // 合法的 JSON 对象，只是很大：不能靠「解析失败」侥幸挡住。
    return JSON.stringify({ nebula_bg: true, filler: 'x'.repeat(LIMIT + 1024), ...extra });
}

test('超过 64 KiB 的请求体回 413 并停止读取（config 路由）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fix-body-'));
    try {
        const context = boot(root);
        const config = context.routes.get(CONFIG_PATH);

        const huge = post(bigJson());
        const res = makeResponse();
        await config.handler(huge, res);
        assert.equal(res.statusCode, 413, `超限应回 413，实际 ${res.statusCode} ${res.body}`);
        assert.equal(res.json.ok, false);
        assert.equal(huge.destroyed, true, '超限后必须销毁连接，不能继续把数据读进内存');

        // 小请求体照常工作。
        const small = post(JSON.stringify({ nebula_bg: true }));
        const ok = makeResponse();
        await config.handler(small, ok);
        assert.equal(ok.statusCode, 200, `正常请求不应受影响，实际 ${ok.statusCode} ${ok.body}`);
        assert.equal(small.destroyed, false);

        // 非法 JSON 仍然 400，与 413 区分开。
        const bad = post('{ not json');
        const badRes = makeResponse();
        await config.handler(bad, badRes);
        assert.equal(badRes.statusCode, 400);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('超过 64 KiB 的请求体回 413（inbox 路由）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fix-body-inbox-'));
    try {
        const context = boot(root);
        const inbox = context.routes.get(INBOX_PATH);
        const huge = post(bigJson({ id: 'm-aaa', action: 'accept' }));
        const res = makeResponse();
        await inbox.handler(huge, res);
        assert.equal(res.statusCode, 413, `超限应回 413，实际 ${res.statusCode} ${res.body}`);
        assert.equal(huge.destroyed, true);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('分片累计超限同样拦住（不是只看单块大小）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fix-body-chunks-'));
    try {
        const context = boot(root);
        const config = context.routes.get(CONFIG_PATH);
        const piece = 'y'.repeat(8 * 1024);
        const chunks = Array.from({ length: 10 }, () => piece); // 80 KiB，分 10 块
        const req = {
            method: 'POST',
            destroyed: false,
            headers: { host: '127.0.0.1:62918' },
            destroy() { req.destroyed = true; },
            async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk; },
        };
        const res = makeResponse();
        await config.handler(req, res);
        assert.equal(res.statusCode, 413);
        assert.equal(req.destroyed, true);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('归档失败留痕：首次与每 10 次各记一条，不刷屏', () => {
    const lines = [];
    const log = { error: (message, data) => lines.push({ message, data }) };
    const report = createFailureReporter(log, '小时归档失败');

    // 同一错误 25 次：记第 1、10、20 次，共 3 条。
    for (let i = 0; i < 25; i += 1) {
        const wrote = report(new Error('pending.md 第 3 行无法解析'), { root: '/mem' });
        assert.equal(wrote, i === 0 || i === 9 || i === 19, `第 ${i + 1} 次不应写日志`);
    }
    assert.equal(lines.length, 3);
    assert.equal(lines[0].data.repeats, 1);
    assert.equal(lines[1].data.repeats, 10);
    assert.equal(lines[2].data.repeats, 20);
    assert.match(lines[0].message, /小时归档失败/);
    assert.equal(lines[0].data.root, '/mem', '上下文要带进日志');

    // 换了一种错误：立即再记一条（故障变化必须可见）。
    const again = report(new Error('INDEX.md 表头缺失'), {});
    assert.equal(again, true);
    assert.equal(lines.length, 4);
    assert.equal(lines[3].data.repeats, 1);

    // 非 Error 对象也不能抛。
    assert.equal(report('纯字符串故障', {}), true);
    assert.equal(lines.length, 5);
});

test('调度器不再用 catch(() => undefined) 吞掉归档/恢复异常', async () => {
    const source = await readFile(new URL('../dist/plugin/scheduler.js', import.meta.url), 'utf8');
    assert.ok(!source.includes('.catch(() => undefined)'),
        '归档与事务恢复的异常必须进日志，不能静默');
    assert.match(source, /createFailureReporter\(log, '小时归档失败'\)/);
    assert.match(source, /createFailureReporter\(log, '事务恢复失败'\)/);
    // 恢复失败后仍要补跑归档：语义不能变（H5 起改为串行 runDue：恢复结束→到期归档补跑）。
    assert.match(source, /recoverTransactions\(root\)[\s\S]{0,300}\.then\(\(\) => runDue\(\)\)/);
});
