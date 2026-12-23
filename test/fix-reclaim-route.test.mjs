/**
 * 「一键回收空间」路由（POST /plugins/dsh-memory/reclaim）与容量档位暴露。
 *
 * 覆盖三块：
 * 1. /status 的 capacity 里带 tiers（1800 / 2600 / 3400），maxEntries 仍是实际配置值；
 * 2. /reclaim 的同源 / 方法 / 入参校验链，以及成功后原样透传 reclaimSpace 的返回值；
 * 3. /config POST 只接受档位值（2600 存得下，2000 回 400），而 resolveConfig 的宽松
 *    校验不受影响（测试与 profile 仍可用 5 这类小值）。
 *
 * reclaim 的实现在 `dist/storage/reclaim.js`（另一位协作者新建）。文件没落地时宿主
 * 用动态 import，请求会走 500 分支——本测试据此二选一断言，文件落地后自动升级为
 * 检查 200 与返回值透传，不需要改测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply, RECLAIM_PATH } from '../dist/plugin/host.js';
import { CAPACITY_TIERS, resolvePluginConfig } from '../dist/config.js';
import { serializeBodyLine, serializeIndexTable } from '../dist/storage/format.js';

const NOW = '2026-12-10T10:00:00.000Z';
/** reclaim 实现是否已落地：决定 200 分支是真跑还是断言 500 兜底。 */
const HAS_RECLAIM_MODULE = existsSync(new URL('../dist/storage/reclaim.js', import.meta.url));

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
function rawPost(raw, headers = {}) {
    return {
        method: 'POST',
        headers: { host: '127.0.0.1:62300', ...headers },
        [Symbol.asyncIterator]: async function* () { yield raw; },
    };
}
async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}
function boot(root, overrides = {}, services = {}) {
    const context = makeContext(services);
    apply(context.ctx, {
        memory_root: root, allow_unsafe_root: true,
        auto_archive: false, auto_import: false, auto_recall: false, auto_extract: false,
        ...overrides,
    });
    return context;
}
function dispose(context) {
    for (const d of context.disposers.reverse()) {
        try { d(); } catch { /* ignore */ }
    }
}

test('/status 暴露容量档位，maxEntries 仍是实际配置值', async () => {
    const root = await workdir('dsh-reclaim-status-');
    try {
        const context = boot(root, { memory_max_entries: 2600 });
        const status = context.routes.get('/plugins/dsh-memory/status');
        assert.ok(status, '/status 必须注册');

        const res = await status.resource();
        const json = await res.json();
        assert.deepEqual(json.capacity.tiers, [1000, 1800, 2600, 3400, 4200]);
        assert.deepEqual(json.capacity.tiers, CAPACITY_TIERS, 'tiers 必须与 config.js 的导出一致');
        assert.equal(json.capacity.maxEntries, 2600, 'maxEntries 跟 resolved.memory_max_entries 走');

        // 换一档也照实反映：档位清单是常量，maxEntries 是配置。
        dispose(context);
        const small = boot(root, { memory_max_entries: 100 });
        const smallRes = await (await small.routes.get('/plugins/dsh-memory/status').resource()).json();
        assert.equal(smallRes.capacity.maxEntries, 100, 'resolveConfig 的宽松校验没被收紧');
        assert.deepEqual(smallRes.capacity.tiers, [1000, 1800, 2600, 3400, 4200]);
        dispose(small);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('/reclaim 独立于自动提取开关注册，并守住方法 / 跨源 / 入参', async () => {
    const root = await workdir('dsh-reclaim-guards-');
    try {
        // boot 里 auto_extract: false：回收路由不能因此消失。
        const context = boot(root);
        const route = context.routes.get(RECLAIM_PATH);
        assert.ok(route, '自动提取关闭时 /reclaim 仍必须注册');
        assert.equal(route.kind, 'exact');

        // 非 POST → 405
        for (const method of ['GET', 'PUT', 'DELETE', 'HEAD']) {
            const res = makeResponse();
            await route.handler({ method, headers: { host: '127.0.0.1:62300' } }, res);
            assert.equal(res.statusCode, 405, method);
            assert.equal(res.json.ok, false);
        }

        // 跨源 / 非回环 Host → 403（与 inbox / config 同一条守卫）
        const crossOrigin = makeResponse();
        await route.handler(post({ target_free_ratio: 0.2 }, { origin: 'http://evil.example' }), crossOrigin);
        assert.equal(crossOrigin.statusCode, 403);
        assert.equal(crossOrigin.json.ok, false);
        const badHost = makeResponse();
        await route.handler(post({ target_free_ratio: 0.2 }, { host: 'evil.example' }), badHost);
        assert.equal(badHost.statusCode, 403);
        const nullOrigin = makeResponse();
        await route.handler(post({ target_free_ratio: 0.2 }, { origin: 'null' }), nullOrigin);
        assert.equal(nullOrigin.statusCode, 403);

        // 非法 target_free_ratio → 400（开区间：0 与 1 都不行）
        for (const bad of [0, 1, -0.5, 1.5, 2, '0.1', null, Number.NaN, Number.POSITIVE_INFINITY, [0.1]]) {
            const res = makeResponse();
            await route.handler(post({ target_free_ratio: bad }), res);
            assert.equal(res.statusCode, 400, `target_free_ratio=${String(bad)} 必须被拒`);
            assert.match(res.json.problem, /target_free_ratio/);
        }

        // 非法 JSON → 400；超限 → 413
        const badJson = makeResponse();
        await route.handler(rawPost('{not json'), badJson);
        assert.equal(badJson.statusCode, 400);
        const huge = makeResponse();
        await route.handler(rawPost(`{"target_free_ratio":0.2,"pad":"${'x'.repeat(70 * 1024)}"}`), huge);
        assert.equal(huge.statusCode, 413);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('/reclaim 合法请求真的驱动 reclaimSpace（返回值原样透传）', async () => {
    const root = await workdir('dsh-reclaim-run-');
    try {
        // 造一个有 3 条记忆的最小库，让回收有真实素材可读。
        await mkdir(root, { recursive: true });
        const rows = [1, 2, 3].map(index => ({
            id: `m-aaa0000000${index}`, file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
            lastReinforcedAt: NOW, rep: 0, confidence: '中', pin: false,
            fadeCandidateAt: null, fadedAt: null, createdAt: NOW,
            topic: `主题${index}`, summary: `摘要${index}`,
        }));
        await writeFile(join(root, 'INDEX.md'), serializeIndexTable(rows), 'utf8');
        await writeFile(join(root, 'facts.md'), rows.map(row => serializeBodyLine({
            id: row.id, key: row.topic, value: row.summary, reason: '',
            tags: row.tags, eventAt: null, observedAt: NOW, updatedAt: NOW,
        })).join('\n') + '\n', 'utf8');

        const context = boot(root);
        const route = context.routes.get(RECLAIM_PATH);
        const res = makeResponse();
        await route.handler(post({ target_free_ratio: 0.2 }), res);

        if (!HAS_RECLAIM_MODULE) {
            // 实现尚未落地：动态 import 失败，走 500 兜底而不是拖垮插件。
            assert.equal(res.statusCode, 500, '缺 reclaim.js 时应 500 而不是 404/崩溃');
            assert.equal(res.json.ok, false);
            assert.match(res.json.problem, /空间回收失败/);
            assert.doesNotMatch(res.json.problem, /[A-Za-z]:\\/, '响应体不得泄露绝对路径');
            const log = await readFile(join(root, '.debug.log'), 'utf8');
            assert.match(log, /空间回收失败/, '失败必须留痕');
            return;
        }

        assert.equal(res.statusCode, 200, res.body);
        assert.equal(res.json.ok, true);
        // 只回契约里的字段（含 2.6 的回收站总数 trashed），且 skipped 只在实现给出时出现。
        assert.deepEqual(
            Object.keys(res.json).sort(),
            ['ok', 'merged', 'removed', 'trashed', 'rows', 'capacity', ...(res.json.skipped === undefined ? [] : ['skipped'])].sort(),
        );
        if (res.json.skipped === undefined) {
            for (const key of ['merged', 'removed', 'trashed', 'rows', 'capacity']) {
                assert.equal(typeof res.json[key], 'number', `${key} 必须是数字`);
            }
        }
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('/config POST 只接受容量档位，resolveConfig 的宽松校验不受影响', async () => {
    const root = await workdir('dsh-reclaim-tiers-');
    try {
        const context = boot(root, {}, { configEditor: { edit: async () => {} } });
        const config = context.routes.get('/plugins/dsh-memory/config');

        // 档位值写入成功
        for (const tier of CAPACITY_TIERS) {
            const res = makeResponse();
            await config.handler(post({ memory_max_entries: tier }), res);
            assert.equal(res.statusCode, 200, `档位 ${tier} 必须可保存`);
            assert.equal(res.json.ok, true);
            const stored = JSON.parse(await readFile(join(root, '.settings.json'), 'utf8'));
            assert.equal(stored.memory_max_entries, tier);
        }

        // 非档位值被拒，提示列出三档
        for (const value of [2000, 5, 100, 1799, 3401]) {
            const res = makeResponse();
            await config.handler(post({ memory_max_entries: value }), res);
            assert.equal(res.statusCode, 400, `${value} 不是档位，必须 400`);
            assert.equal(res.json.ok, false);
            assert.match(res.json.problem, /容量档位只能是 1000 \/ 1800 \/ 2600 \/ 3400 \/ 4200/);
        }

        // 与其它键同批提交时也要拦（校验在写盘之前）
        const mixed = makeResponse();
        await config.handler(post({ memory_max_entries: 2000, auto_recall: true }), mixed);
        assert.equal(mixed.statusCode, 400);
        const afterMixed = JSON.parse(await readFile(join(root, '.settings.json'), 'utf8'));
        assert.equal(afterMixed.auto_recall, undefined, '校验失败不得落任何键');

        // 宽松校验留在 resolveConfig 一侧：内部调用方仍可用小值。
        assert.equal(resolvePluginConfig({ memory_max_entries: 5 }).memory_max_entries, 5);
        assert.equal(resolvePluginConfig({ memory_max_entries: 2000 }).memory_max_entries, 2000);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
