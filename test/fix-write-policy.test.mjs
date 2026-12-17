/**
 * 写入审计第 3/4 批策略与入口回归（lead）：
 * M3 配置保存/根校验、M4 Inbox 状态与并发、M7 根策略落写入门控/叶子链接、
 * L2 首尾空白入口校验、L5 导入归一化/自识别/relocate schema/整合审计。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { apply } from '../dist/plugin/host.js';
import { createMemoryTools } from '../dist/plugin/tools.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { importCandidatesBatch } from '../dist/storage/import-batch.js';
import { writeInbox, readInbox, appendInbox, updateInboxStatus, inboxEntryDigest } from '../dist/storage/inbox.js';
import { writePending, readPending } from '../dist/storage/pending-store.js';
import { serializeIndexTable, serializeBodyLine } from '../dist/storage/format.js';
import { parseCandidates, isCandidateWritable } from '../dist/core/validation.js';
import { appendHitLine } from '../dist/storage/hits.js';
import { scanImportSources } from '../dist/import/sources.js';
import { consolidateOnce } from '../dist/storage/consolidate-run.js';
import { pruneRetention } from '../dist/storage/retention.js';
import {
  checkMemoryRoot, resetMappedNetworkDriveCache,
} from '../dist/storage/paths.js';

const NOW = '2026-12-17T10:20:00.000Z';
const OLD = '2026-01-01T00:00:00.000Z';
const workdir = prefix => mkdtemp(join(tmpdir(), prefix));

function candidate(key, value, tags = ['a', 'b', 'c']) {
  return { key, value, reason: '测试', tags, confidence: '高', pin: false, event_at: null };
}
function entry(over = {}) {
  return {
    id: 'm-aaa00000001', file: 'facts.md', zone: 'hot', tags: ['a', 'b', 'c'],
    lastReinforcedAt: OLD, rep: 0, confidence: '高', pin: false,
    fadeCandidateAt: null, fadedAt: null, createdAt: OLD, topic: '主题', summary: '旧值',
    ...over,
  };
}
function bodyOf(item, over = {}) {
  return {
    id: item.id, key: item.topic, value: item.summary, reason: '原因', tags: item.tags,
    eventAt: null, observedAt: OLD, updatedAt: OLD, ...over,
  };
}
async function seedVault(root, entries) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
  const facts = entries.filter(item => item.zone !== 'faded').map(item => serializeBodyLine(bodyOf(item)));
  const faded = entries.filter(item => item.zone === 'faded').map(item => serializeBodyLine(bodyOf(item)));
  if (facts.length > 0) await writeFile(join(root, 'facts.md'), `${facts.join('\n')}\n`, 'utf8');
  if (faded.length > 0) await writeFile(join(root, 'faded.md'), `${faded.join('\n')}\n`, 'utf8');
}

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
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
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
function boot(root, overrides = {}, services = {}) {
  const context = makeContext(services);
  apply(context.ctx, {
    memory_root: root, allow_unsafe_root: true,
    auto_archive: false, auto_import: false, auto_consolidate: false,
    auto_recall: false, auto_extract: false,
    ...overrides,
  });
  return context;
}
function dispose(context) {
  for (const d of context.disposers.reverse()) {
    try { d(); } catch { /* ignore */ }
  }
}
const CONFIG_PATH = '/plugins/dsh-memory/config';
const INBOX_PATH = '/plugins/dsh-memory/inbox';

// ---------------------------------------------------------------- M3

test('M3 memory_root 保存语义校验：相对路径/空串被拒，绝对路径照常保存', async () => {
  const root = await workdir('dsh-write-m3-root-');
  try {
    const context = boot(root, {}, { configEditor: { edit: async () => {} } });
    const config = context.routes.get(CONFIG_PATH);
    for (const [value, pattern] of [
      ['relative/memory', /绝对路径/],
      ['./memory', /绝对路径/],
      ['', /不能为空/],
      ['   ', /不能为空/],
      ['C:\\bad<>path', /非法字符/],
    ]) {
      const res = makeResponse();
      await config.handler(post({ memory_root: value }), res);
      assert.equal(res.statusCode, 400, `${value} 必须被拒`);
      assert.match(res.json.problem, pattern);
    }
    const ok = makeResponse();
    await config.handler(post({ memory_root: root }), ok);
    assert.equal(ok.statusCode, 200, ok.body);
    dispose(context);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M3 手改的非法 memory_root 不会生效，配置视图回落到当前根', async () => {
  const root = await workdir('dsh-write-m3-badstored-');
  try {
    await writeFile(join(root, '.settings.json'), JSON.stringify({ memory_root: 'relative/evil' }), 'utf8');
    const context = boot(root);
    const res = makeResponse();
    await context.routes.get(CONFIG_PATH).handler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.config.memory_root, root, '非法存盘值应被忽略并显示 Profile 的当前根');
    dispose(context);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M3 跨文件保存原子：目标 .settings.json 写失败时回滚两侧外观与设置，返回真实失败', async () => {
  const base = await workdir('dsh-write-m3-rollback-');
  const oldRoot = join(base, 'old');
  const target = join(base, 'target');
  try {
    await mkdir(oldRoot, { recursive: true });
    await mkdir(target, { recursive: true });
    await writeFile(join(oldRoot, 'INDEX.md'), '| 旧库 |\n', 'utf8');
    await writeFile(join(target, 'INDEX.md'), '| 目标已有库 |\n', 'utf8');
    const oldUi = JSON.stringify({ theme: 'paper', future: 'old-keep' });
    const targetUi = JSON.stringify({ theme: 'paper', future: 'target-keep' });
    await writeFile(join(oldRoot, '.ui.json'), oldUi, 'utf8');
    await writeFile(join(target, '.ui.json'), targetUi, 'utf8');
    // 目标 .settings.json 是目录：行为配置写入必然失败。
    await mkdir(join(target, '.settings.json'), { recursive: true });
    await writeFile(join(target, '.settings.json', 'blocker'), 'x', 'utf8');
    const context = boot(oldRoot, {}, { configEditor: { edit: async () => {} } });
    const res = makeResponse();
    await context.routes.get(CONFIG_PATH).handler(post({ memory_root: target, theme: 'linear' }), res);
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json.ok, false);
    assert.match(res.json.problem, /行为配置写入失败/);
    assert.equal(await readFile(join(oldRoot, '.ui.json'), 'utf8'), oldUi, '旧库外观必须回滚到请求前');
    assert.equal(await readFile(join(target, '.ui.json'), 'utf8'), targetUi, '目标库外观必须回滚到请求前');
    assert.equal(existsSync(join(oldRoot, '.settings.json')), false, '旧库行为配置不得落盘');
    assert.equal((await readdir(join(target, '.settings.json'))).includes('blocker'), true);
    dispose(context);
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('M3 profile editor.edit 失败不再静默：响应标注 profileSynced=false，并写日志', async () => {
  const root = await workdir('dsh-write-m3-profile-');
  try {
    const context = boot(root, {}, { configEditor: { edit: async () => { throw new Error('profile 写失败'); } } });
    const res = makeResponse();
    await context.routes.get(CONFIG_PATH).handler(post({ auto_recall: true }), res);
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.profileSynced, false);
    assert.ok(Array.isArray(res.json.warnings) && res.json.warnings.some(line => line.includes('profile 配置同步失败')));
    const log = await readFile(join(root, '.debug.log'), 'utf8');
    assert.match(log, /profile 配置同步失败/);
    dispose(context);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- M4

test('M4 Inbox accept 遇到 deferred：返回 409 并保持 pending，不得标 accepted', async () => {
  const root = await workdir('dsh-write-m4-deferred-');
  try {
    await mkdir(root, { recursive: true });
    const item = {
      id: 'c-deferred', topic: '偏好', summary: '用户喜欢简洁的回复', tags: ['a', 'b', 'c'],
      confidence: '高', reason: '明确说过', source: {}, status: 'pending', createdAt: NOW,
    };
    await writeInbox(root, [item]);
    const context = boot(root, { new_per_hour: 0, new_per_day: 0 });
    const res = makeResponse();
    await context.routes.get(INBOX_PATH).handler(post({ id: 'c-deferred', action: 'accept' }), res);
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.action, 'deferred');
    assert.equal(res.json.status, 'pending');
    const entries = await readInbox(root);
    assert.equal(entries.find(entry => entry.id === 'c-deferred').status, 'pending');
    assert.equal(existsSync(join(root, 'INDEX.md')), false);
    assert.equal((await readPending(root)).length, 1, '候选应进入待重试队列');
    dispose(context);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M4 Inbox accept 遇到队列满 rejected：返回 409 保持 pending，旧队列不变', async () => {
  const root = await workdir('dsh-write-m4-rejected-');
  try {
    await mkdir(root, { recursive: true });
    await writePending(root, [{
      candidate: candidate('旧排队', '旧排队内容'),
      status: { kind: 'queued' }, queuedAt: NOW, session: 'archive', runId: 'old',
    }]);
    await writeInbox(root, [{
      id: 'c-full', topic: '新主题', summary: '队列满时接受的新候选内容', tags: ['a', 'b', 'c'],
      confidence: '高', reason: '', source: {}, status: 'pending', createdAt: NOW,
    }]);
    const context = boot(root, { max_pending_rows: 1, new_per_hour: 0, new_per_day: 0 });
    const res = makeResponse();
    await context.routes.get(INBOX_PATH).handler(post({ id: 'c-full', action: 'accept' }), res);
    assert.equal(res.statusCode, 409, res.body);
    assert.equal(res.json.action, 'rejected');
    assert.equal(res.json.status, 'pending');
    assert.equal((await readInbox(root)).find(entry => entry.id === 'c-full').status, 'pending');
    assert.deepEqual((await readPending(root)).map(row => row.candidate.key), ['旧排队']);
    dispose(context);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M4 Inbox 同 topic 替换生成新 id，条件更新不会把未审阅新内容一并标 accepted', async () => {
  const root = await workdir('dsh-write-m4-stale-');
  try {
    await mkdir(root, { recursive: true });
    const { entry: first } = await appendInbox(root, {
      topic: '语言', summary: '回复用中文', tags: ['a', 'b', 'c'], confidence: '高',
      reason: '', source: {}, status: 'pending', createdAt: NOW,
    });
    const digest = inboxEntryDigest(first);
    const { entry: replaced, replaced: didReplace } = await appendInbox(root, {
      topic: '语言', summary: '回复用英文并附中文翻译', tags: ['a', 'b', 'c'], confidence: '高',
      reason: '', source: {}, status: 'pending', createdAt: NOW,
    });
    assert.equal(didReplace, true);
    assert.notEqual(replaced.id, first.id, '替换内容必须生成新 id');
    // 旧审阅者按旧 id + 旧指纹做条件更新：找不到/不匹配，不得标记替换后的新内容。
    assert.equal(await updateInboxStatus(root, first.id, 'accepted', digest), null);
    const entries = await readInbox(root);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, replaced.id);
    assert.equal(entries[0].status, 'pending');
    assert.equal(entries[0].summary, '回复用英文并附中文翻译');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- M7 / D4

test('M7/D4 不安全根（映射网络盘）在 allow_unsafe_root=false 时拒绝写入并说明原因', async () => {
  const root = await workdir('dsh-write-m7-policy-');
  const previousEnv = process.env.DSH_MEMORY_MAPPED_DRIVES;
  try {
    const drive = (root.match(/^([A-Za-z]):/) || [])[1];
    assert.ok(drive, '临时目录应在盘符路径下');
    process.env.DSH_MEMORY_MAPPED_DRIVES = drive.toUpperCase();
    resetMappedNetworkDriveCache();
    const strict = resolveConfig({ allow_unsafe_root: false });
    const check = checkMemoryRoot(root, { allowUnsafe: false });
    assert.equal(check.ok, false);
    assert.ok(check.problems.some(line => line.includes('网络盘')), check.problems.join('；'));
    await assert.rejects(() => rememberCandidate(root, candidate('主题', '内容'), {
      now: NOW, runId: 'm7-denied', config: strict,
    }), /记忆根目录策略拒绝写入/);
    assert.equal(existsSync(join(root, 'INDEX.md')), false, '拒绝时不得落盘');
    assert.equal(existsSync(join(root, 'facts.md')), false);
    // 显式打开 allow_unsafe_root 后放行，但仍有告警。
    const allowed = resolveConfig({ allow_unsafe_root: true });
    const checkAllowed = checkMemoryRoot(root, { allowUnsafe: true });
    assert.equal(checkAllowed.ok, true);
    assert.ok(checkAllowed.warnings.some(line => line.includes('网络盘')));
    const outcome = await rememberCandidate(root, candidate('主题', '内容'), {
      now: NOW, runId: 'm7-allowed', config: allowed,
    });
    assert.equal(outcome.kind, 'created');
  }
  finally {
    if (previousEnv === undefined) delete process.env.DSH_MEMORY_MAPPED_DRIVES;
    else process.env.DSH_MEMORY_MAPPED_DRIVES = previousEnv;
    resetMappedNetworkDriveCache();
    await rm(root, { recursive: true, force: true });
  }
});

test('M7 目录被替换成指向根外的链接：append 命中分片拒绝写入且不在根外建目录', async (t) => {
  const root = await workdir('dsh-write-m7-link-');
  const outside = await workdir('dsh-write-m7-outside-');
  try {
    let linked = false;
    try {
      await symlink(outside, join(root, 'hits'), process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    }
    catch {
      linked = false;
    }
    if (!linked) {
      t.skip('当前环境不允许创建目录链接，跳过根外写入用例');
      return;
    }
    await assert.rejects(() => appendHitLine(root, {
      session: 'session-A', id: 'm-1', injectedAt: NOW, match: 'exact', score: 1,
      clue: 'normal', stage: 'injected',
    }), /越出记忆根目录/);
    assert.equal(existsSync(join(outside, 'session-A')), false, '不得顺着链接在根外创建会话目录');
    assert.equal((await readdir(outside)).length, 0);
  }
  finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- L2 / L5

test('L2 首尾空白在入口统一拒绝（parseCandidates / remember / isCandidateWritable）', async () => {
  const root = await workdir('dsh-write-l2-');
  try {
    await mkdir(root, { recursive: true });
    const base = { key: '主题', value: '值', reason: '', tags: ['a', 'b', 'c'], confidence: '高', pin: false, event_at: null };
    for (const [field, bad] of [
      ['key', { ...base, key: ' 主题 ' }],
      ['value', { ...base, value: ' 值 ' }],
      ['reason', { ...base, reason: ' 理由 ' }],
    ]) {
      assert.throws(() => parseCandidates({ candidates: [bad] }), /首尾不得有空白/, `${field} 带空白应在入口被拒`);
      assert.equal(isCandidateWritable(bad), false);
    }
    await assert.rejects(() => rememberCandidate(root, { ...base, key: ' 主题 ' }, {
      now: NOW, runId: 'trim-key', config: resolveConfig({}),
    }), /首尾不得有空白/);
    await assert.rejects(() => rememberCandidate(root, { ...base, value: ' 值 ' }, {
      now: NOW, runId: 'trim-value', config: resolveConfig({}),
    }), /首尾不得有空白/);
    assert.equal(existsSync(join(root, 'INDEX.md')), false);
    // 合法输入照常写入。
    const ok = await rememberCandidate(root, base, { now: NOW, runId: 'trim-ok', config: resolveConfig({}) });
    assert.equal(ok.kind, 'created');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L5 导入冲突判定按最终 key 归一化：全半角/大小写/空白变体不得再造近似重复', async () => {
  const root = await workdir('dsh-write-l5-import-');
  try {
    await mkdir(root, { recursive: true });
    const config = resolveConfig({});
    const first = await rememberCandidate(root, candidate('Ａ（Ｂ）', '旧内容'), {
      now: NOW, runId: 'seed-key', config,
    });
    assert.equal(first.kind, 'created');
    const outcome = await importCandidatesBatch(root, [candidate('a(b)', '新来的外部内容')], {
      now: NOW, runId: 'import-normalized', config: resolveConfig({
        new_per_hour: Number.MAX_SAFE_INTEGER, new_per_day: Number.MAX_SAFE_INTEGER,
        batch_total: Number.MAX_SAFE_INTEGER, batch_update: Number.MAX_SAFE_INTEGER,
      }),
    });
    assert.equal(outcome.conflicted, 1);
    assert.equal(outcome.created, 0);
    assert.equal(outcome.updated, 0);
    const { readIndex } = await import('../dist/storage/repository.js');
    const entries = await readIndex(root);
    assert.equal(entries.length, 1, '不能因大小写/全半角变体多造一条');
    assert.equal(entries[0].summary, '旧内容', '外部导入不得覆盖已有记忆');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L5 自导入识别走 realpath + 大小写归一；导入源自身不被当成外部记忆', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('大小写变体路径仅在 Windows 上免管理员即可构造');
    return;
  }
  const home = await workdir('dsh-write-l5-home-');
  try {
    const root = join(home, '.claude', 'memory');
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'note.md'), '# 偏好\n\n用户要求所有回复简洁明了，并且先给结论。\n', 'utf8');
    const sources = await scanImportSources({
      config: resolveConfig({}), home, selfRoot: root.toUpperCase(),
    });
    assert.ok(!sources.some(source => source.path.startsWith(root)), '指向自身的候选必须被跳过');
  }
  finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('L5 memory_relocate 工具 schema 显式接受 allow_unsafe_target，并与执行路径一致', async () => {
  const base = await workdir('dsh-write-l5-relocate-');
  const root = join(base, 'vault');
  const target = join(base, 'moved');
  try {
    await seedVault(root, [entry({ topic: '主题', summary: '摘要' })]);
    const config = resolveConfig({ allowed_relocate_roots: [base], allow_unsafe_root: true });
    const tools = Object.fromEntries(createMemoryTools(root, config).map(tool => [tool.name, tool]));
    const schema = tools.memory_relocate.parameters;
    assert.equal(schema.additionalProperties, false);
    assert.equal(schema.properties.allow_unsafe_target?.type, 'boolean', 'schema 必须声明该参数，否则模型调用被运行时拒绝');
    const result = await tools.memory_relocate.execute({ target, allow_unsafe_target: true });
    assert.equal(result.ok, true, JSON.stringify(result.problems));
    assert.ok(existsSync(join(target, 'INDEX.md')));
  }
  finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('L5 整合日志留审计哈希（sha=16位），不回显被删正文原文', async () => {
  const root = await workdir('dsh-write-l5-consolidate-');
  try {
    const a = entry({ id: 'm-1', topic: '记忆插件配置', summary: '记忆插件的配置项保存在本地文件中，并且详细说明见文档。' });
    const b = entry({ id: 'm-2', topic: '记忆插件配置项', summary: '记忆插件的配置项保存在本地文件中，并且详细说明见文档。' });
    await seedVault(root, [a, b]);
    const result = await consolidateOnce(root, {
      now: new Date(NOW), threshold: 0.6,
      config: resolveConfig({ allow_unsafe_root: true }),
    });
    assert.equal(result.ran, true);
    assert.equal(result.merged, 1);
    assert.match(result.merged === 1 ? await readFile(join(root, 'consolidate.log'), 'utf8') : '', /sha=[0-9a-f]{16}/);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H5 启动链里整合失败必须可见、不写今日完成标记，修复后同日可重试', async () => {
  const root = await workdir('dsh-write-h5-consolidate-');
  const previousWarn = console.warn;
  console.warn = () => undefined;
  try {
    const a = entry({ id: 'm-1', topic: '记忆插件配置', summary: '记忆插件的配置项保存在本地文件中，并且详细说明见文档。' });
    const b = entry({ id: 'm-2', topic: '记忆插件配置项', summary: '记忆插件的配置项保存在本地文件中，并且详细说明见文档。' });
    await seedVault(root, [a, b]);
    // 让归档锁路径被同名文件占住：整合抢锁/持锁必然失败（快速、不需要等待）。
    await writeFile(join(root, '.lock'), 'not a directory', 'utf8');
    const context = boot(root, { auto_consolidate: true });
    const waitFor = async (check, message) => {
      // 整合的短写锁等待预算 5 秒；这里等它耗尽后记录失败日志。
      const deadline = Date.now() + 7000;
      for (;;) {
        if (await check()) return;
        if (Date.now() > deadline) throw new Error(message);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await waitFor(async () => {
      const log = await readFile(join(root, '.debug.log'), 'utf8').catch(() => '');
      return log.includes('记忆整合失败');
    }, '整合失败必须写入 .debug.log');
    const log = await readFile(join(root, '.debug.log'), 'utf8');
    assert.match(log, /记忆整合失败/);
    assert.equal(existsSync(join(root, '.consolidate.json')), false, '失败不得写今日完成标记');
    dispose(context);
    // 修复锁路径后同日可重试成功。
    await rm(join(root, '.lock'), { force: true });
    const retried = await consolidateOnce(root, {
      now: new Date(NOW), threshold: 0.6, config: resolveConfig({ allow_unsafe_root: true }),
    });
    assert.equal(retried.ran, true, JSON.stringify(retried));
    assert.equal(retried.merged, 1);
    assert.ok(existsSync(join(root, '.consolidate.json')));
  }
  finally {
    console.warn = previousWarn;
    await rm(root, { recursive: true, force: true });
  }
});

test('L3 保留期治理：裁剪旧回执与隔离件，超期未消费分片删除前写审计', async () => {
  const root = await workdir('dsh-write-l3-');
  try {
    await mkdir(join(root, 'hits', 'quarantine', 'session-q'), { recursive: true });
    await mkdir(join(root, 'hits', 'session-old'), { recursive: true });
    const nowMs = Date.parse(NOW);
    const oldMs = nowMs - 10 * 86_400_000;
    const oldDate = new Date(oldMs);
    const oldAt = oldDate.toISOString();
    await writeFile(join(root, 'hits', '.receipts.json'), JSON.stringify({
      'session-a:1': oldAt,
      'session-a:2': NOW,
    }), 'utf8');
    const oldQuarantine = join(root, 'hits', 'quarantine', 'session-q', '2026-12-01-10.log');
    const oldSidecar = `${oldQuarantine}.reason.json`;
    await writeFile(oldQuarantine, 'bad-shard\n', 'utf8');
    await writeFile(oldSidecar, '{}\n', 'utf8');
    await utimes(oldQuarantine, oldDate, oldDate);
    await utimes(oldSidecar, oldDate, oldDate);
    const newQuarantine = join(root, 'hits', 'quarantine', 'session-q', '2026-12-17-09.log');
    await writeFile(newQuarantine, 'bad-shard\n', 'utf8');
    const staleShard = join(root, 'hits', 'session-old', '2026-12-01-10.log');
    await writeFile(staleShard, 'old-hit\n', 'utf8');
    await utimes(staleShard, oldDate, oldDate);
    const freshShard = join(root, 'hits', 'session-old', '2026-12-17-09.log');
    await writeFile(freshShard, 'new-hit\n', 'utf8');
    const removed = await pruneRetention(root, resolveConfig({ stream_keep_days: 7, allow_unsafe_root: true }), NOW);
    assert.equal(removed.receipts, 1);
    const receipts = JSON.parse(await readFile(join(root, 'hits', '.receipts.json'), 'utf8'));
    assert.deepEqual(Object.keys(receipts), ['session-a:2'], '只删超期回执，保留期内仍用于去重');
    assert.equal(existsSync(oldQuarantine), false);
    assert.equal(existsSync(oldSidecar), false);
    assert.equal(existsSync(newQuarantine), true);
    assert.equal(removed.quarantine, 2);
    assert.equal(existsSync(staleShard), false, '超期未消费分片可被清理');
    assert.equal(existsSync(freshShard), true, '保留期内未消费分片不得删');
    assert.equal(removed.expiredShards, 1);
    const audit = await readFile(join(root, 'reconcile.log'), 'utf8');
    assert.match(audit, /hits-expired-pruned session=session-old hour=2026-12-01-10/);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});
