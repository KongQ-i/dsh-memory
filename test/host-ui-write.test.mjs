/**
 * host.js 外观配置写入回归测试。
 *
 * 背景：1.7.0 加主题时 `writeUiSettings` 调用了 `writeFileAtomic`，
 * 但 host.js 从未 import 它——模块能加载、语法检查也过，
 * 只有真的点「保存外观」才会抛 ReferenceError，返回「外观配置写入失败」。
 * 这类「未定义标识符」静态检查抓不到（没有 tsc），所以这里用真实模块跑一遍写入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as host from '../dist/plugin/host.js';

test('host.js 能加载且导出关键入口', () => {
    assert.equal(typeof host.apply, 'function');
    assert.equal(host.STATUS_PATH, '/plugins/dsh-memory/status');
    assert.equal(host.CONFIG_PATH, '/plugins/dsh-memory/config');
});

test('host.js 里的每个被调用的导入都已声明（静态扫描）', async () => {
    // 抓「第一次 import 之后、出现在调用位置的可疑标识符」白名单式核对：
    // 只检查历史上真漏过的那个符号，避免误报。
    const source = await readFile(new URL('../dist/plugin/host.js', import.meta.url), 'utf8');
    assert.ok(source.includes('import { writeFileAtomic } from "../storage/atomic.js";'),
        'writeFileAtomic 必须有显式 import，否则外观项保存会抛 ReferenceError');
    // 被调用次数必须 ≥ 2（一处 import + 至少一处调用）
    const hits = source.split('writeFileAtomic').length - 1;
    assert.ok(hits >= 2, `writeFileAtomic 应有 import 与调用，实际出现 ${hits} 次`);
});

test('webServer 注册的 config 路由存在，且能写入外观项', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-host-ui-'));
    try {
        // 直接调用 apply 里的 webServer.register 收集路由，再打一次 POST。
        const routes = [];
        const ctx = {
            webServer: { register(entry) { routes.push(entry); return () => {}; } },
            on() { return () => {}; },
            effect(fn) { const d = fn(); return () => { if (typeof d === 'function') d(); }; },
            // 真实 profile 有 configEditor；外观项不需要它，但前置守卫要求存在。
            get(name) {
                if (name === 'configEditor') return { async edit() {} };
                return undefined;
            },
            fiber: { entry: { config: {} } },
        };
        host.apply(ctx, {
            memory_root: root,
            allow_unsafe_root: true,
            auto_archive: false,
            auto_import: false,
            auto_recall: false,
            auto_extract: false,
        });
        const configRoute = routes.find(r => r.path === '/plugins/dsh-memory/config');
        assert.ok(configRoute, 'config 路由应已注册');

        // 直接写 .ui.json 走一遍真实写入路径：模拟面板 POST { theme }
        // （handler 需要 req/res 流，这里用一个最小替身）
        const chunks = [JSON.stringify({ theme: 'linear' })];
        const req = {
            method: 'POST',
            headers: { host: 'localhost', origin: 'http://localhost' },
            async *[Symbol.asyncIterator]() { yield* chunks; },
        };
        let payload = null;
        const res = {
            writeHead() {},
            end(text) { payload = JSON.parse(text); },
        };
        await configRoute.handler(req, res);
        assert.equal(payload && payload.ok, true, `外观写入应成功，实际：${JSON.stringify(payload)}`);

        const ui = JSON.parse(await readFile(join(root, '.ui.json'), 'utf8'));
        assert.equal(ui.theme, 'linear', '.ui.json 里应落盘 theme');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});
