/**
 * 回归：设置面板的「假开关」与 `.ui.json` 丢字段。
 *
 * 修之前（实测）：`BEHAVIOUR_KEYS` 手写了 9 项，`BEHAVIOUR_SCHEMA` 有 12 项。
 * `memory_max_entries`、`auto_consolidate`、`consolidate_threshold` 能过校验、
 * `hasBehaviour` 为真、接口回 `{ ok: true, restart: true }`，但 `writeStoredSettings`
 * 只按 BEHAVIOUR_KEYS 遍历，把它们静默丢弃；`readStoredSettings` 同样丢，
 * 所以手写 .settings.json 也救不回来——面板上的「自动整合」关掉后重启又打开。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../dist/plugin/host.js';

const CONFIG_PATH = '/plugins/dsh-memory/config';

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
    return { ctx, routes, disposers, services };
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
function get(headers = {}) {
    return { method: 'GET', headers: { host: '127.0.0.1:62918', ...headers } };
}
function boot(root, services = {}) {
    const context = makeContext({ configEditor: { edit: async () => {} }, ...services });
    apply(context.ctx, {
        memory_root: root,
        auto_archive: false,
        auto_import: false,
        auto_recall: false,
        auto_extract: false,
        auto_consolidate: false,
    });
    return context;
}
function dispose(context) {
    for (const d of context.disposers.reverse()) {
        try { d(); } catch { /* ignore */ }
    }
}

test('BEHAVIOUR_KEYS 由 schema 派生，且在 schema 之后声明', async () => {
    const source = await readFile(new URL('../dist/plugin/host.js', import.meta.url), 'utf8');
    assert.match(source, /const BEHAVIOUR_KEYS = Object\.keys\(BEHAVIOUR_SCHEMA\);/,
        'BEHAVIOUR_KEYS 必须由 schema 派生，否则两份清单还会再漂移');
    const schemaAt = source.indexOf('const BEHAVIOUR_SCHEMA');
    const keysAt = source.indexOf('const BEHAVIOUR_KEYS');
    assert.ok(schemaAt > 0 && keysAt > schemaAt, 'BEHAVIOUR_KEYS 必须在 BEHAVIOUR_SCHEMA 之后声明');
    // 旧的手写数组不能再出现
    assert.ok(!source.includes("'auto_archive', 'auto_import', 'auto_recall', 'auto_extract', 'auto_confirm', 'extract_idle_minutes'"),
        '手写的 BEHAVIOUR_KEYS 数组必须删除');
});

test('schema 里的 11 个可写行为项全部落盘，重启后不回退', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fix-keys-'));
    try {
        const context = boot(root);
        const config = context.routes.get(CONFIG_PATH);
        assert.ok(config, 'config 路由应已注册');

        const patch = {
            auto_archive: true,
            auto_import: false,
            auto_recall: true,
            auto_extract: true,
            auto_confirm: false,
            allow_unsafe_root: true,
            extract_idle_minutes: 15,
            extract_min_messages: 8,
            memory_max_entries: 2600,
            auto_consolidate: false,
            consolidate_threshold: 0.72,
        };
        const res = makeResponse();
        await config.handler(post(patch), res);
        assert.equal(res.statusCode, 200, `保存应成功，实际：${res.body}`);
        assert.equal(res.json.ok, true);
        assert.equal(res.json.restart, true);

        const stored = JSON.parse(await readFile(join(root, '.settings.json'), 'utf8'));
        for (const [key, value] of Object.entries(patch)) {
            assert.equal(stored[key], value, `${key} 必须写进 .settings.json`);
        }

        // memory_root 单独走一次（值等于当前根，不触发迁移），同样必须落盘。
        const rootRes = makeResponse();
        await config.handler(post({ memory_root: root }), rootRes);
        assert.equal(rootRes.statusCode, 200, `memory_root 保存应成功，实际：${rootRes.body}`);
        const stored2 = JSON.parse(await readFile(join(root, '.settings.json'), 'utf8'));
        assert.equal(stored2.memory_root, root);

        // 模拟重启：新上下文只读文件，面板拿到的必须是上次保存的值（不是默认值）。
        const rebooted = boot(root);
        const view = makeResponse();
        await rebooted.routes.get(CONFIG_PATH).handler(get(), view);
        assert.equal(view.statusCode, 200);
        const live = view.json.config;
        assert.equal(live.auto_consolidate, false, 'auto_consolidate 重启后必须还是 false');
        assert.equal(live.memory_max_entries, 2600, 'memory_max_entries 重启后必须还是 2600');
        assert.equal(live.consolidate_threshold, 0.72, 'consolidate_threshold 重启后必须还是 0.72');
        assert.equal(live.auto_confirm, false);
        assert.equal(live.auto_recall, true);
        assert.equal(live.extract_min_messages, 8);
        assert.equal(live.memory_root, root);
        dispose(rebooted);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});

test('.ui.json 读改写保留未知字段', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-fix-ui-'));
    try {
        // 别的版本/手写写进去的字段，本模块不认识但不能吃掉。
        const original = {
            nebula: true,
            nebulaOpacity: 0.46,
            theme: 'paper',
            futureFlag: 'keep-me',
            nested: { a: 1, b: [2, 3] },
        };
        await writeFile(join(root, '.ui.json'), JSON.stringify(original), 'utf8');

        const context = boot(root);
        const config = context.routes.get(CONFIG_PATH);

        // 读：未知字段合并到默认值之上，已知键规范化。
        const view = makeResponse();
        await config.handler(get(), view);
        assert.equal(view.statusCode, 200);
        assert.equal(view.json.config.theme, 'paper');
        assert.equal(view.json.config.nebula_opacity, 0.46);

        // 写：只改一个外观项，未知字段必须还在。
        const res = makeResponse();
        await config.handler(post({ nebula_opacity: 0.8 }), res);
        assert.equal(res.statusCode, 200, `外观保存应成功，实际：${res.body}`);
        const after = JSON.parse(await readFile(join(root, '.ui.json'), 'utf8'));
        assert.equal(after.nebulaOpacity, 0.8);
        assert.equal(after.theme, 'paper');
        assert.equal(after.futureFlag, 'keep-me', '未知字段不能被整份覆盖抹掉');
        assert.deepEqual(after.nested, { a: 1, b: [2, 3] }, '嵌套未知字段同样要保留');

        // 再改主题，前一次的未知字段依旧在。
        const res2 = makeResponse();
        await config.handler(post({ theme: 'linear' }), res2);
        assert.equal(res2.statusCode, 200);
        const final = JSON.parse(await readFile(join(root, '.ui.json'), 'utf8'));
        assert.equal(final.theme, 'linear');
        assert.equal(final.futureFlag, 'keep-me');
        assert.deepEqual(final.nested, { a: 1, b: [2, 3] });
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
});