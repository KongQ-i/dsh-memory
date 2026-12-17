/**
 * 回归：同源校验的 DNS rebinding 绕过，以及切换记忆库的零校验与错误信息泄漏。
 *
 * 修之前（实测）：`if (host !== '' && originHost === host.toLowerCase()) return true;`
 * 让 rebinding 天然通过——浏览器以为自己在 evil.com，请求打到 127.0.0.1，
 * `Host: evil.com:端口` 与 `Origin: http://evil.com` 一致，于是 POST /config
 * （改 memory_root，把整库复制到任意目录）、POST /inbox（直接写正式库）、
 * POST /extract（刷模型）全部放行。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../dist/plugin/host.js';

const CONFIG_PATH = '/plugins/dsh-memory/config';
const INBOX_PATH = '/plugins/dsh-memory/inbox';
const PICK_PATH = '/plugins/dsh-memory/pick-folder';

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
    });
    return context;
}
function dispose(context) {
    for (const d of context.disposers.reverse()) {
        try { d(); } catch { /* ignore */ }
    }
}
async function workdir(prefix) {
    return mkdtemp(join(tmpdir(), prefix));
}

test('同源矩阵：只有回环 Host + 回环 Origin 放行', async () => {
    const root = await workdir('dsh-fix-origin-');
    try {
        const context = boot(root);
        const config = context.routes.get(CONFIG_PATH);
        const inbox = context.routes.get(INBOX_PATH);
        const pick = context.routes.get(PICK_PATH);

        // [说明, headers, 期望放行]
        const matrix = [
            ['rebind(evil.com/evil.com)', { host: 'evil.com', origin: 'http://evil.com' }, false],
            ['rebind(带端口)', { host: 'evil.com:62918', origin: 'http://evil.com:62918' }, false],
            ['panel(127.0.0.1/127.0.0.1)', { host: '127.0.0.1:62918', origin: 'http://127.0.0.1:62918' }, true],
            ['crosssite(127.0.0.1/evil.com)', { host: '127.0.0.1:62918', origin: 'http://evil.com' }, false],
            ['noOrigin+loopback', { host: '127.0.0.1:62918' }, true],
            ['noOrigin+evilHost', { host: 'evil.com' }, false],
            ['noOrigin+缺失 Host', {}, true],
            ['ipv6 回环', { host: '[::1]:62918', origin: 'http://[::1]:62918' }, true],
            ['ipv6 rebind', { host: '[::1]:62918', origin: 'http://evil.com' }, false],
            ['localhost 跨端口', { host: '127.0.0.1:62918', origin: 'http://localhost:5173' }, true],
            ['Origin: null', { host: '127.0.0.1:62918', origin: 'null' }, false],
            ['Origin: file://', { host: '127.0.0.1:62918', origin: 'file:///C:/x.html' }, false],
            ['https 回环源', { host: 'localhost:62918', origin: 'https://localhost:62918' }, true],
        ];
        for (const [label, headers, allowed] of matrix) {
            // GET 只做校验，不动任何状态，用来单独量同源判定。
            const res = makeResponse();
            await config.handler(get(headers), res);
            const expected = allowed ? 200 : 403;
            assert.equal(res.statusCode, expected, `${label} 应为 ${expected}，实际 ${res.statusCode}`);
            if (!allowed) assert.equal(res.json.ok, false);
        }

        // 三个写路由对 rebinding 攻击（Host 与 Origin 同为 evil.com）都必须 403。
        for (const route of [config, inbox, pick]) {
            const res = makeResponse();
            await route.handler(post({ nebula_bg: true }, { host: 'evil.com', origin: 'http://evil.com' }), res);
            assert.equal(res.statusCode, 403, `${route.path} 必须拒绝 rebinding`);
        }
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('切换到子目录里的「已有库」被拒绝，兄弟目录照常切换', async () => {
    const base = await workdir('dsh-fix-existing-');
    try {
        const root = join(base, 'lib');
        await mkdir(root, { recursive: true });
        const context = boot(root);
        const config = context.routes.get(CONFIG_PATH);

        // 当前库内部的一个子目录也带 INDEX.md：切过去等于让库把自己当内容。
        const inner = join(root, 'inner');
        await mkdir(inner, { recursive: true });
        await writeFile(join(inner, 'INDEX.md'), '| id | 主题 |\n', 'utf8');
        const nested = makeResponse();
        await config.handler(post({ memory_root: inner }), nested);
        assert.equal(nested.statusCode, 400, `必须拒绝切到子目录，实际 ${nested.statusCode} ${nested.body}`);
        assert.match(nested.json.problem, /位于当前记忆库内部/);
        assert.ok(Array.isArray(nested.json.problems) && nested.json.problems.length > 0);

        // 兄弟目录里的另一个库仍然允许切换（不能因为修复把正常功能打死）。
        const sibling = join(base, 'other-lib');
        await mkdir(sibling, { recursive: true });
        await writeFile(join(sibling, 'INDEX.md'), '| id | 主题 |\n', 'utf8');
        const ok = makeResponse();
        await config.handler(post({ memory_root: sibling }), ok);
        assert.equal(ok.statusCode, 200, `兄弟库应可切换，实际 ${ok.statusCode} ${ok.body}`);
        assert.equal(ok.json.migration.kind, 'existing');
        dispose(context);
    }
    finally {
        await rm(base, { recursive: true, force: true });
    }
});

test('500 响应只回错误类别，完整信息进 .debug.log', async () => {
    const root = await workdir('dsh-fix-leak-');
    const secret = 'C:\\Users\\somebody\\very-secret-place';
    try {
        const context = boot(root, {
            directoryPicker: {
                capability: () => ({
                    kind: 'native',
                    pick: async () => {
                        const error = new Error(`EACCES: permission denied, open '${secret}\\.ui.json'`);
                        error.code = 'EACCES';
                        throw error;
                    },
                }),
            },
        });
        const pick = context.routes.get(PICK_PATH);
        const res = makeResponse();
        await pick.handler(post({}), res);
        assert.equal(res.statusCode, 500);
        assert.match(res.json.problem, /EACCES/, '对外应回错误类别');
        assert.ok(!res.body.includes('very-secret-place'), `响应体不得泄漏绝对路径：${res.body}`);
        assert.ok(!res.body.includes('C:\\'), '响应体不得包含盘符路径');

        const log = await readFile(join(root, '.debug.log'), 'utf8');
        assert.match(log, /文件夹选择器失败/, '失败必须留痕');
        assert.ok(log.includes('very-secret-place'), '完整 message 应进日志，便于排查');

        // 静态兜底：三处把 error.message 直接回给客户端的写法都不能再出现。
        const source = await readFile(new URL('../dist/plugin/host.js', import.meta.url), 'utf8');
        assert.ok(!source.includes('problem: error && error.message'),
            'host.js 不得再把 error.message 原样回给客户端');
        const categoryUses = source.split('errorCategory(').length - 1;
        assert.ok(categoryUses >= 4, `errorCategory 应有定义 + 3 处调用，实际出现 ${categoryUses} 次`);
        dispose(context);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});