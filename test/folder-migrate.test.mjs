/**
 * 记忆目录切换：面板上选一个新文件夹，保存时把现有记忆迁过去。
 *
 * 这里钉住三条边界：
 * 1. 目标是空目录 → 复制全部文件（含 INDEX），原目录保留；
 * 2. 目标已有记忆库（有 INDEX.md）→ 视为「切换到那个库」，不覆盖；
 * 3. 目标非空又不是记忆库 → 拒绝，不能把记忆撒进别人的目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../dist/plugin/host.js';

const INDEX_HEADER = [
  '| id | 文件 | 区 | tags | last_reinforced_at | rep | conf | pin | fade_cand | faded_at | created_at | 主题 | 摘要 |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  '',
].join('\n');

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
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  return { ctx, routes, disposers };
}

function makeResponse() {
  return {
    statusCode: 0,
    body: '',
    writeHead(code) { this.statusCode = code; },
    end(body) { this.body = body ?? ''; },
    get json() { return JSON.parse(this.body); },
  };
}

function postBody(obj) {
  return {
    method: 'POST',
    [Symbol.asyncIterator]: async function* () {
      yield JSON.stringify(obj);
    },
  };
}

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-migrate-'));
  await writeFile(join(root, 'INDEX.md'), INDEX_HEADER);
  await writeFile(join(root, 'facts.md'), '# facts\n');
  await writeFile(join(root, '.settings.json'), '{"auto_extract":false}');
  return root;
}

function boot(root, services = {}) {
  const context = makeContext(services);
  apply(context.ctx, {
    memory_root: root,
    allow_unsafe_root: true,
    auto_archive: false,
    auto_import: false,
    auto_recall: false,
    auto_extract: false,
  });
  return context;
}

async function saveConfig(context, patch) {
  const res = makeResponse();
  await context.routes.get('/plugins/dsh-memory/config').handler(postBody(patch), res);
  return res;
}

test('切到空目录：保存时自动迁移，配置写进新目录', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-migrate-case-'));
  try {
    const root = await makeRoot();
    const target = join(base, 'new-memory');
    const context = boot(root, { configEditor: { edit: async () => {} } });
    const res = await saveConfig(context, { memory_root: target });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.migration.kind, 'migrated');
    assert.ok(res.json.migration.copiedFiles >= 3, '至少应复制 INDEX、正文与设置');
    assert.ok(existsSync(join(target, 'INDEX.md')), '新目录应有 INDEX.md');
    assert.ok(existsSync(join(target, 'facts.md')));
    const settings = JSON.parse(await readFile(join(target, '.settings.json'), 'utf8'));
    assert.equal(settings.memory_root, target, '新目录的设置文件要指向自己');
    assert.ok(existsSync(join(root, 'INDEX.md')), '原目录保留作为备份');
    for (const dispose of context.disposers.reverse()) {
      try { dispose(); }
      catch { /* ignore */ }
    }
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('切到已有记忆库：直接切换，不覆盖对方文件', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-migrate-case-'));
  try {
    const root = await makeRoot();
    const other = join(base, 'other-lib');
    await mkdir(other, { recursive: true });
    await writeFile(join(other, 'INDEX.md'), '| 别的记忆库 |');
    const context = boot(root, { configEditor: { edit: async () => {} } });
    const res = await saveConfig(context, { memory_root: other });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.migration.kind, 'existing');
    assert.equal(await readFile(join(other, 'INDEX.md'), 'utf8'), '| 别的记忆库 |', '不能覆盖已有库');
    for (const dispose of context.disposers.reverse()) {
      try { dispose(); }
      catch { /* ignore */ }
    }
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('切到非空普通目录：拒绝，不动任何文件', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-memory-migrate-case-'));
  try {
    const root = await makeRoot();
    const busy = join(base, 'busy');
    await mkdir(busy, { recursive: true });
    await writeFile(join(busy, 'notes.txt'), 'hello');
    const context = boot(root, { configEditor: { edit: async () => {} } });
    const res = await saveConfig(context, { memory_root: busy });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json.ok, false);
    assert.ok(String(res.json.problem).includes('迁移失败'));
    assert.deepEqual(await readdir(busy), ['notes.txt'], '目标目录不能被写入');
    for (const dispose of context.disposers.reverse()) {
      try { dispose(); }
      catch { /* ignore */ }
    }
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('选择文件夹：有原生选择器就返回路径，没有就 501', async () => {
  const root = await makeRoot();
  try {
    // 没有选择器：面板应提示手填
    const plain = boot(root);
    const miss = makeResponse();
    await plain.routes.get('/plugins/dsh-memory/pick-folder').handler({ method: 'POST' }, miss);
    assert.equal(miss.statusCode, 501);
    assert.equal(miss.json.ok, false);

    // 有原生选择器：拿到用户选的目录
    const picked = join(tmpdir(), 'picked-folder');
    const withPicker = boot(root, { directoryPicker: { capability: () => ({ kind: 'native', pick: async () => picked }) } });
    const hit = makeResponse();
    await withPicker.routes.get('/plugins/dsh-memory/pick-folder').handler({ method: 'POST' }, hit);
    assert.equal(hit.statusCode, 200);
    assert.equal(hit.json.path, picked);

    // 用户取消：ok + path null
    const cancelCtx = boot(root, { directoryPicker: { capability: () => ({ kind: 'native', pick: async () => null }) } });
    const cancel = makeResponse();
    await cancelCtx.routes.get('/plugins/dsh-memory/pick-folder').handler({ method: 'POST' }, cancel);
    assert.equal(cancel.statusCode, 200);
    assert.equal(cancel.json.cancelled, true);
    for (const context of [plain, withPicker, cancelCtx]) {
      for (const dispose of context.disposers.reverse()) {
        try { dispose(); }
        catch { /* ignore */ }
      }
    }
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});