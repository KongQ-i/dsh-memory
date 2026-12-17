/**
 * 宿主接线测试：不启动 DSH，用假 ctx 跑 apply()。
 *
 * 自动提取最容易出问题的地方不在算法，而在「挂没挂上」：会话事件拿不拿得到
 * 用户发言与助手回复、llm 服务的 stream 签名对不对、路由有没有注册。
 * 这里把这些接线钉住，避免只有单测通过、真机上却一条候选都没有。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../dist/plugin/host.js';
import { readInbox } from '../dist/storage/inbox.js';

const REPLY = JSON.stringify([
  { topic: '回复语言', summary: '以后回复一律使用中文', tags: ['约定'], confidence: '高' },
]);

function fakeLlm() {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: REPLY };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

function makeContext(services) {
  const routes = new Map();
  const listeners = [];
  const turnEnd = [];
  const disposers = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    },
    on(event, handler) {
      if (event === 'session/event') listeners.push(handler);
      if (event === 'agent/turn-stopping') turnEnd.push(handler);
      return () => {};
    },
    get(name) {
      return services[name];
    },
    fiber: {},
    webServer: {
      register(route) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  return { ctx, routes, listeners, turnEnd, disposers };
}

function makeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers ?? {}; },
    end(body) { this.body = body ?? ''; },
    get json() { return JSON.parse(this.body); },
  };
}

function userEvent(id, text) {
  return {
    type: 'user/message',
    surfaceOp: 'append',
    data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  };
}

function assistantEvent(id, text) {
  return {
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { message: { id, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } },
  };
}

function optionServices(llm) {
  return {
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  };
}

async function cleanup(dir) {
  for (let i = 0; i < 10; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    }
    catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

test('宿主接线：会话事件被记录、POST /extract 真的写出候选', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-host-'));
  try {
    const llm = fakeLlm();
    const { ctx, routes, listeners, disposers } = makeContext(optionServices(llm));
    apply(ctx, {
      memory_root: root,
      allow_unsafe_root: true,
      auto_archive: false,
      auto_import: false,
      auto_recall: false,
      auto_extract: true,
      auto_confirm: false,
      extract_min_messages: 2,
      extract_idle_minutes: 10,
    });

    assert.equal(listeners.length, 1, 'session/event 监听器应挂上');
    assert.ok(routes.has('/plugins/dsh-memory/extract'), '手动提取路由应注册');
    assert.ok(routes.has('/plugins/dsh-memory/inbox'), 'inbox 裁决路由应注册');
    assert.ok(routes.has('/plugins/dsh-memory/config'), '配置路由应注册');

    const session = { id: 'session-test', header: { origin: undefined } };
    listeners[0](session, userEvent('u1', '以后回复都用中文'));
    listeners[0](session, assistantEvent('a1', '好的'));
    // 召回注入是 user 消息但不是用户说的；系统提示同样不该进缓冲
    listeners[0](session, {
      type: 'user/message',
      surfaceOp: 'append',
      data: { id: 'r1', role: 'user', content: [{ type: 'text', text: '历史记忆注入' }], source: { kind: 'dsh-memory-recall' } },
    });
    // 子代理会话不参与记忆提取
    listeners[0]({ id: 'session-child', header: { origin: 'subagent' } }, userEvent('u9', '子代理说的话'));
    // 工具结果也不是对话
    listeners[0](session, {
      type: 'tool/result',
      data: { message: { id: 't1', role: 'tool', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool' } } },
    });

    const res = makeResponse();
    await routes.get('/plugins/dsh-memory/extract').handler({ method: 'POST' }, res);
    assert.equal(res.statusCode, 200);
    const payload = res.json;
    assert.equal(payload.ok, true);
    const landed = payload.results.reduce((sum, item) => sum + (item.written ?? 0) + (item.saved ?? 0), 0);
    assert.equal(landed, 1);
    assert.equal(llm.calls.length, 1);
    assert.equal(llm.calls[0].model, 'deepseek-chat', '用当前默认模型，不乱选');
    assert.equal(llm.calls[0].provider, 'deepseek');

    const entries = await readInbox(root);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].topic, '回复语言');
    assert.equal(entries[0].source.sessionId, 'session-test');
    assert.notEqual(entries[0].source.sessionId, 'session-child');

    // 重复事件（同 id）：不重复计数，也不会再调模型
    listeners[0](session, userEvent('u1', '以后回复都用中文'));
    listeners[0](session, assistantEvent('a1', '好的'));
    const again = makeResponse();
    await routes.get('/plugins/dsh-memory/extract').handler({ method: 'POST' }, again);
    assert.equal(llm.calls.length, 1);

    // inbox 裁决：accept 后候选状态变化，并且真的写进 INDEX
    const accepted = makeResponse();
    await routes.get('/plugins/dsh-memory/inbox').handler({
      method: 'POST',
      [Symbol.asyncIterator]: async function* () {
        yield JSON.stringify({ id: entries[0].id, action: 'accept' });
      },
    }, accepted);
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json.ok, true);
    const after = await readInbox(root);
    assert.equal(after[0].status, 'accepted');
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('回复语言'));

    const log = await readFile(join(root, '.debug.log'), 'utf8');
    assert.ok(log.includes('自动提取已启用'));
    assert.ok(log.includes('自动提取完成'));

    for (const dispose of disposers.reverse()) {
      try { dispose(); }
      catch { /* 清理失败不影响结论 */ }
    }
  }
  finally {
    await cleanup(root);
  }
});

test('宿主接线：auto_confirm 打开时候选直接入正式库', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-host-'));
  try {
    const { ctx, routes, listeners, disposers } = makeContext(optionServices(fakeLlm()));
    apply(ctx, {
      memory_root: root,
      allow_unsafe_root: true,
      auto_archive: false,
      auto_import: false,
      auto_recall: false,
      auto_extract: true,
      auto_confirm: true,
      extract_min_messages: 2,
    });
    const session = { id: 'session-direct', header: {} };
    listeners[0](session, userEvent('u1', '以后回复都用中文'));
    listeners[0](session, assistantEvent('a1', '好'));
    const res = makeResponse();
    await routes.get('/plugins/dsh-memory/extract').handler({ method: 'POST' }, res);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.results[0].saved, 1);
    assert.equal((await readInbox(root)).length, 0);
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('回复语言'), '候选应写进正式索引');
    for (const dispose of disposers.reverse()) {
      try { dispose(); }
      catch { /* ignore */ }
    }
  }
  finally {
    await cleanup(root);
  }
});
test('默认行为：不配置 auto_confirm 时直接写正式库，不再让用户确认', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-host-'));
  try {
    const { ctx, routes, listeners, disposers } = makeContext(optionServices(fakeLlm()));
    apply(ctx, {
      memory_root: root,
      allow_unsafe_root: true,
      auto_archive: false,
      auto_import: false,
      auto_recall: false,
      auto_extract: true,
      extract_min_messages: 2,
    });
    const session = { id: 'session-default', header: {} };
    listeners[0](session, userEvent('u1', '以后回复都用中文'));
    listeners[0](session, assistantEvent('a1', '好'));
    const res = makeResponse();
    await routes.get('/plugins/dsh-memory/extract').handler({ method: 'POST' }, res);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.results[0].saved, 1, '默认应直写');
    assert.equal(res.json.results[0].written, 0);
    assert.equal((await readInbox(root)).length, 0, 'inbox 不该有东西');
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('回复语言'));
    for (const dispose of disposers.reverse()) {
      try { dispose(); }
      catch { /* ignore */ }
    }
  }
  finally {
    await cleanup(root);
  }
});

test('回合结束自动记忆：不需要用户点任何按钮', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-host-'));
  try {
    const { ctx, listeners, turnEnd, disposers } = makeContext(optionServices(fakeLlm()));
    apply(ctx, {
      memory_root: root,
      allow_unsafe_root: true,
      auto_archive: false,
      auto_import: false,
      auto_recall: false,
      auto_extract: true,
      extract_min_messages: 2,
    });
    assert.equal(turnEnd.length, 1, 'turn-stopping 监听器应挂上');
    const session = { id: 'session-turn', header: {} };
    listeners[0](session, userEvent('u1', '以后回复都用中文'));
    listeners[0](session, assistantEvent('a1', '好'));
    turnEnd[0]({ agent: { session } });
    const deadline = Date.now() + 4000;
    let index = '';
    while (Date.now() < deadline) {
      try {
        index = await readFile(join(root, 'INDEX.md'), 'utf8');
      }
      catch { index = ''; }
      if (index.includes('回复语言')) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(index.includes('回复语言'), '回合结束后应自动写入正式库');
    assert.equal((await readInbox(root)).length, 0);
    for (const dispose of disposers.reverse()) {
      try { dispose(); }
      catch { /* ignore */ }
    }
  }
  finally {
    await cleanup(root);
  }
});

test('重启后补历史：会话首次出现时把 deriveMessages 补进缓冲，只补一次', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-memory-host-'));
  try {
    const llm = fakeLlm();
    const { ctx, routes, listeners, disposers } = makeContext(optionServices(llm));
    apply(ctx, {
      memory_root: root,
      allow_unsafe_root: true,
      auto_archive: false,
      auto_import: false,
      auto_recall: false,
      auto_extract: true,
      auto_confirm: true,
      extract_min_messages: 2,
    });
    let derived = 0;
    const history = [
      { id: 'h1', role: 'user', content: [{ type: 'text', text: '我喜欢简洁的回复' }], source: { kind: 'user' } },
      { id: 'h2', role: 'assistant', content: [{ type: 'text', text: '好的' }], source: { kind: 'model' } },
    ];
    const session = { id: 'session-seed', header: {}, deriveMessages: () => { derived += 1; return history; } };
    listeners[0](session, userEvent('u1', '再来一句'));
    const res = makeResponse();
    await routes.get('/plugins/dsh-memory/extract').handler({ method: 'POST' }, res);
    assert.equal(res.json.ok, true);
    const prompt = llm.calls[0].messages[0].content[0].text;
    assert.ok(prompt.includes('我喜欢简洁的回复'), '重启前的历史应进入摘要');
    // 同会话再来事件：不再重复 derive
    listeners[0](session, userEvent('u2', '又来一句'));
    assert.equal(derived, 1);
    for (const dispose of disposers.reverse()) {
      try { dispose(); }
      catch { /* ignore */ }
    }
  }
  finally {
    await cleanup(root);
  }
});
