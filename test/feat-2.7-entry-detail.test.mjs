/**
 * 2.7.0 关联记忆详情：
 * - GET /plugins/dsh-memory/entry 只读、同源、GET only、严格校验单个 id；
 * - 从 INDEX + 正文（热区/冷区）读取完整 value/reason/tags/元数据，不截断；
 * - 不存在/非法/跨源/写方法返回对应 4xx，不泄露路径和文件内容；读取不修改任何记忆文件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply, ENTRY_PATH } from '../dist/plugin/host.js';
import { serializeIndexTable, serializeBodyLine } from '../dist/storage/format.js';

const AT = '2026-12-22T08:00:00.000Z';
const BASE = 'http://127.0.0.1:62918';

function makeContext() {
  const routes = new Map();
  const disposers = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    on() { return () => {}; },
    get() { return undefined; },
    fiber: { entry: { config: {} } },
    webServer: {
      register(route) { routes.set(route.path, route); return () => routes.delete(route.path); },
    },
  };
  return { ctx, routes, disposers };
}

test('2.7·GET /plugins/dsh-memory/entry：按 id 只读完整记忆，热/冷区、校验与同源防护', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-entry-view-'));
  const context = makeContext();
  try {
    const hotEntry = {
      id: 'm-view0000001', file: 'facts.md', zone: 'hot', tags: ['调用追踪', '记忆详情', '面板'],
      lastReinforcedAt: AT, rep: 3, confidence: '高', pin: true, fadeCandidateAt: null, fadedAt: null,
      createdAt: AT, topic: '关联记忆详情', summary: '点击编号查看完整内容'
    };
    const coldEntry = {
      id: 'm-view0000002', file: 'faded.md', zone: 'faded', tags: ['长文', '冷区', '边界'],
      lastReinforcedAt: AT, rep: 1, confidence: '中', pin: false, fadeCandidateAt: '2026-12-23T08:00:00.000Z',
      fadedAt: AT, createdAt: AT, topic: '冷区里的记忆', summary: '冷区也有完整正文'
    };
    const hotBody = {
      id: hotEntry.id, key: hotEntry.topic,
      value: '先给结论，再补充必要细节。完整正文包含特殊字符 <img src=x onerror="window.__xss=1">，不截断。',
      reason: '<b>仅作为文本展示</b>的来源说明', tags: [...hotEntry.tags], eventAt: '2026-12-22',
      observedAt: AT, updatedAt: '2026-12-22T08:30:00.000Z'
    };
    const coldBody = {
      id: coldEntry.id, key: coldEntry.topic,
      value: '冷区记忆的正文：即使已移入冷区，点开编号仍能读到完整内容。',
      reason: '用于验证冷区正文也能读取', tags: [...coldEntry.tags], eventAt: null,
      observedAt: AT, updatedAt: AT
    };
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable([hotEntry, coldEntry]), 'utf8');
    await writeFile(join(root, 'facts.md'), `${serializeBodyLine(hotBody)}\n`, 'utf8');
    await writeFile(join(root, 'faded.md'), `${serializeBodyLine(coldBody)}\n`, 'utf8');

    apply(context.ctx, {
      memory_root: root, allow_unsafe_root: true, auto_archive: false,
      auto_import: false, auto_recall: false, auto_extract: false, auto_consolidate: false
    });
    const route = context.routes.get(ENTRY_PATH);
    assert.ok(route && typeof route.resource === 'function', '详情路由必须注册为只读 resource');
    assert.equal(route.kind, 'exact');
    const before = {
      index: await readFile(join(root, 'INDEX.md'), 'utf8'),
      facts: await readFile(join(root, 'facts.md'), 'utf8'),
      faded: await readFile(join(root, 'faded.md'), 'utf8')
    };
    const call = async (path, options = {}) => {
      const response = await route.resource(new Request(options.url ?? BASE + path, {
        method: options.method ?? 'GET',
        headers: options.headers ?? {}
      }));
      const text = await response.text();
      return { status: response.status, text, json: text ? JSON.parse(text) : null, headers: response.headers };
    };

    const ok = await call(`${ENTRY_PATH}?id=${encodeURIComponent(hotEntry.id)}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(ok.json.entry).sort(), [
      'eventAt', 'id', 'observedAt', 'reason', 'summary', 'tags', 'topic', 'updatedAt', 'value'
    ]);
    assert.deepEqual(ok.json.entry, {
      id: hotBody.id, topic: hotBody.key, summary: hotEntry.summary, value: hotBody.value,
      reason: hotBody.reason, tags: hotBody.tags, eventAt: hotBody.eventAt,
      observedAt: hotBody.observedAt, updatedAt: hotBody.updatedAt
    });
    assert.equal(ok.json.entry.value, hotBody.value, '完整 value 原样返回，不截断不改写');
    assert.equal(ok.json.entry.reason, hotBody.reason, '完整 reason 原样返回');
    assert.ok(!ok.text.includes(root), '响应不带磁盘路径');

    const cold = await call(`${ENTRY_PATH}?id=${encodeURIComponent(coldEntry.id)}`);
    assert.equal(cold.status, 200);
    assert.equal(cold.json.entry.value, coldBody.value, '冷区记忆也能读完整正文');
    assert.equal(cold.json.entry.topic, coldBody.key);
    assert.equal(cold.json.entry.eventAt, '');

    // 缺失 / 不存在的记忆：404，不带任何正文。
    const missing = await call(`${ENTRY_PATH}?id=m-doesnotexist`);
    assert.equal(missing.status, 404);
    assert.equal(missing.json.ok, false);
    assert.equal(typeof missing.json.problem, 'string');
    assert.equal(missing.json.entry, undefined);
    // 非法 id：缺失、空、过多、重复参数、路径片段、超长、NUL。全部 400。
    for (const query of [
      '', '?id=', '?id=..', '?id=../INDEX.md', '?id=..%2Ffacts.md', '?id=m-view0000001%00',
      '?id=a'.concat('b'.repeat(64)), '?id=m-view0000001&id=m-view0000002', '?id=.hidden..'
    ]) {
      const res = await call(ENTRY_PATH + query);
      assert.equal(res.status, 400, `非法 id 应返回 400: ${query}`);
      assert.equal(res.json.ok, false);
      assert.ok(!res.text.includes(root), '错误响不应泄露路径');
      assert.ok(!res.text.includes(hotBody.value), '非法请求不得返回正文');
    }
    // 只接受 GET：写方法和其他方法 405，且带 Allow。
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      const res = await call(`${ENTRY_PATH}?id=${encodeURIComponent(hotEntry.id)}`, { method });
      assert.equal(res.status, 405, `${method} 应返回 405`);
      assert.equal(res.headers.get('allow'), 'GET');
      assert.equal(res.json.ok, false);
    }
    // 同源/回环：非回环 Host、外部 Origin、null Origin 全部 403；回环 Origin 可读。
    const validPath = `${ENTRY_PATH}?id=${encodeURIComponent(hotEntry.id)}`;
    for (const attempt of [
      { url: 'http://evil.example:62918' + validPath, headers: { origin: 'http://evil.example' } },
      { url: 'http://127.0.0.1:62918' + validPath, headers: { origin: 'http://evil.example' } },
      { url: BASE + validPath, headers: { origin: 'null' } }
    ]) {
      const res = await call('', attempt);
      assert.equal(res.status, 403);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.entry, undefined);
    }
    const localOk = await call('', { url: BASE + validPath, headers: { origin: 'http://localhost:5173' } });
    assert.equal(localOk.status, 200);
    assert.equal(localOk.json.entry.id, hotEntry.id);

    // 全程只读：INDEX、facts、faded 逐字节未变。
    assert.deepEqual({
      index: await readFile(join(root, 'INDEX.md'), 'utf8'),
      facts: await readFile(join(root, 'facts.md'), 'utf8'),
      faded: await readFile(join(root, 'faded.md'), 'utf8')
    }, before, '读取详情不得修改任何记忆文件');
  }
  finally {
    for (const dispose of [...context.disposers].reverse()) {
      try { dispose(); } catch { /* ignore */ }
    }
    await rm(root, { recursive: true, force: true });
  }
});
