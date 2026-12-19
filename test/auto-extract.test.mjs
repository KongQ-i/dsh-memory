/**
 * 自动提取适配器的行为测试。
 *
 * 这里钉住的是「多记一条脏记忆比少记一条更糟」这条底线：
 * 召回注入的内容不算对话、同一条消息不会重复进缓冲、提取过的历史重启后不再重提、
 * 连续失败会放弃而不是每分钟烧一次模型调用、auto_confirm 直写时不再塞 inbox。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAutoExtractor, isRecordableMessage } from '../dist/adapters/auto-extract.js';
import { readInbox } from '../dist/storage/inbox.js';

const REPLY = JSON.stringify([
  { topic: '回复语言', summary: '以后回复一律使用中文', tags: ['约定'], confidence: '高', reason: '用户明确要求' },
]);

function message(id, role, text, kind = role === 'user' ? 'user' : 'model') {
  return { id, role, content: [{ type: 'text', text }], source: { kind } };
}

function fakeLlm(behavior) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      return (async function* () {
        const out = await behavior(calls.length, options);
        if (out instanceof Error) throw out;
        if (typeof out === 'string') {
          yield { type: 'text-delta', index: 0, text: out };
        }
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
}

function makeExtractor(root, overrides = {}) {
  const { config, ...rest } = overrides;
  return createAutoExtractor({
    root,
    config: { extract_idle_minutes: 10, extract_min_messages: 2, ...(config ?? {}) },
    resolveModel: () => ({ provider: 'p', model: 'm' }),
    now: () => '2026-11-22T06:00:00.000Z',
    log: { debug() {}, info() {}, warn() {}, error() {} },
    ...rest,
  });
}

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'dsh-memory-auto-extract-'));
}

test('记录过滤：召回注入、工具结果、系统消息都不算对话', () => {
  assert.equal(isRecordableMessage(message('u1', 'user', '你好')), true);
  assert.equal(isRecordableMessage(message('a1', 'assistant', '在的')), true);
  assert.equal(isRecordableMessage(message('r1', 'user', '记忆上下文', 'dsh-memory-recall')), false);
  assert.equal(isRecordableMessage({ id: 't1', role: 'tool', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool' } }), false);
  assert.equal(isRecordableMessage({ role: 'user', content: [], source: { kind: 'user' } }), false);
  assert.equal(isRecordableMessage(null), false);
});

test('缓冲：同一批消息重复进来只记一次，跨会话互不影响', async () => {
  const root = await tempDir();
  try {
    const extractor = makeExtractor(root, { llm: fakeLlm(() => REPLY) });
    const batch = [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好的')];
    extractor.recordBatch('s1', batch);
    extractor.recordBatch('s1', batch);
    extractor.recordBatch('s2', [message('u2', 'user', '另一个会话')]);
    const status = extractor.status();
    assert.equal(status.find(item => item.sessionId === 's1').buffered, 2);
    assert.equal(status.find(item => item.sessionId === 's1').activity, 2);
    assert.equal(status.find(item => item.sessionId === 's2').buffered, 1);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('门槛：只带工具调用的助手消息也算一条对话，但没有文字就不进摘要', async () => {
  const root = await tempDir();
  try {
    const extractor = makeExtractor(root, { config: { extract_min_messages: 3 }, llm: fakeLlm(() => REPLY) });
    extractor.recordBatch('s1', [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: '把包升个版本' }], source: { kind: 'user' } },
      { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'ops_bash', arguments: '{}' }], source: { kind: 'model' } },
      { id: 'a2', role: 'assistant', content: [{ type: 'text', text: '升好了' }], source: { kind: 'model' } },
    ]);
    const [status] = extractor.status();
    assert.equal(status.activity, 3);
    assert.equal(status.buffered, 2, '工具调用那条不进摘要');
    const [result] = await extractor.flush({ force: true });
    assert.equal(result.written, 1);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('提取：候选进 inbox，提取过的历史不会重新入缓冲', async () => {
  const root = await tempDir();
  try {
    const llm = fakeLlm(() => REPLY);
    const extractor = makeExtractor(root, { llm });
    extractor.recordBatch('s1', [
      message('u1', 'user', '以后回复都用中文'),
      message('a1', 'assistant', '好的，之后都用中文'),
    ]);
    const results = await extractor.flush({ force: true });
    assert.equal(results[0].written, 1);
    assert.equal(llm.calls.length, 1);
    const entries = await readInbox(root);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].status, 'pending');
    assert.equal(entries[0].topic, '回复语言');
    assert.equal(entries[0].source.sessionId, 's1');
    // 同一批历史再喂一遍：水位把整段跳过
    extractor.recordBatch('s1', [
      message('u1', 'user', '以后回复都用中文'),
      message('a1', 'assistant', '好的，之后都用中文'),
    ]);
    assert.equal(extractor.status()[0].buffered, 0);
    // 再来一条新消息，只记新的那条
    extractor.recordBatch('s1', [
      message('u1', 'user', '以后回复都用中文'),
      message('a1', 'assistant', '好的，之后都用中文'),
      message('u2', 'user', '另外每周五同步一次进度'),
    ]);
    assert.equal(extractor.status()[0].buffered, 1);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('重启后不重提：水位持久化到 .extract.json', async () => {
  const root = await tempDir();
  try {
    const first = makeExtractor(root, { llm: fakeLlm(() => REPLY) });
    first.recordBatch('s1', [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好')]);
    await first.flush({ force: true });
    first.dispose();
    await new Promise(resolve => setTimeout(resolve, 80));
    const state = JSON.parse(await readFile(join(root, '.extract.json'), 'utf8'));
    assert.equal(state.sessions.s1.watermark, 'a1');

    const second = makeExtractor(root, { llm: fakeLlm(() => '[]') });
    second.recordBatch('s1', [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好')]);
    assert.equal(second.status()[0].buffered, 0);
    second.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('去重：inbox 里已有同主题的待确认候选时不再重复生成', async () => {
  const root = await tempDir();
  try {
    const first = makeExtractor(root, { llm: fakeLlm(() => REPLY) });
    first.recordBatch('s1', [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好')]);
    await first.flush({ force: true });
    first.dispose();
    // 同一主题在另一段对话里再次出现：模型仍返回它，但 inbox 已有 pending
    const again = makeExtractor(root, { llm: fakeLlm(() => REPLY) });
    again.recordBatch('s1', [message('u2', 'user', '重复一次：以后回复都用中文'), message('a2', 'assistant', '明白')]);
    const results = await again.flush({ force: true });
    assert.equal(results[0].written, 0);
    assert.equal(results[0].candidates, 0);
    assert.equal((await readInbox(root)).length, 1);
    again.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('auto_confirm：直接写正式库，不再塞 inbox', async () => {
  const root = await tempDir();
  try {
    const saved = [];
    const extractor = makeExtractor(root, {
      config: { auto_confirm: true },
      llm: fakeLlm(() => REPLY),
      saveCandidate: async (candidate, meta) => { saved.push({ candidate, meta }); },
    });
    extractor.recordBatch('s1', [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好')]);
    const results = await extractor.flush({ force: true });
    assert.equal(results[0].saved, 1);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].candidate.key, '回复语言');
    assert.equal(saved[0].candidate.value, '以后回复一律使用中文');
    assert.equal(saved[0].meta.sessionId, 's1');
    assert.equal((await readInbox(root)).length, 0);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('失败上限：同一段对话连错 3 次就放弃，不再烧模型调用', async () => {
  const root = await tempDir();
  try {
    let calls = 0;
    const llm = fakeLlm(() => {
      calls += 1;
      return new Error('provider down');
    });
    const extractor = makeExtractor(root, { llm });
    extractor.recordBatch('s1', [message('u1', 'user', '以后回复都用中文'), message('a1', 'assistant', '好')]);
    for (let i = 0; i < 3; i += 1) {
      const [result] = await extractor.flush({ force: true });
      assert.equal(result.error, true);
    }
    assert.equal(calls, 3);
    // 放弃后缓冲清空、水位推进：下一次直接跳过
    assert.equal(extractor.status()[0].buffered, 0);
    const [after] = await extractor.flush({ force: true });
    assert.equal(after.skipped, 'too-few');
    assert.equal(calls, 3);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('模型无输出：算成功（推进水位），不反复重试', async () => {
  const root = await tempDir();
  try {
    const llm = fakeLlm(() => '');
    const extractor = makeExtractor(root, { llm });
    extractor.recordBatch('s1', [message('u1', 'user', '今天天气不错'), message('a1', 'assistant', '确实')]);
    const [first] = await extractor.flush({ force: true });
    assert.equal(first.skipped, 'no-output');
    const [second] = await extractor.flush({ force: true });
    assert.equal(second.skipped, 'too-few');
    assert.equal(llm.calls.length, 1);
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('模型流报错：保留缓冲并等待重试，不把失败当空答案推进水位', async () => {
  const root = await tempDir();
  try {
    let calls = 0;
    const llm = {
      stream() {
        calls += 1;
        return (async function* () {
          if (calls === 1) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'UNSUPPORTED_REASONING_EFFORT',
                  message: 'provider "p" model "m" does not support reasoning effort "none"',
                },
              },
            };
            return;
          }
          yield { type: 'text-delta', index: 0, text: REPLY };
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    };
    const extractor = makeExtractor(root, { llm });
    extractor.recordBatch('s1', [
      message('u1', 'user', '以后回复都用中文'),
      message('a1', 'assistant', '好的，之后都用中文'),
    ]);
    const [failed] = await extractor.flush({ force: true });
    assert.equal(failed.skipped, 'model-error');
    assert.equal(calls, 1);
    assert.equal(extractor.status()[0].buffered, 2, '失败后必须保留缓冲');
    assert.equal(extractor.status()[0].watermark, null, '失败后不能推进水位');
    const [retried] = await extractor.flush({ force: true });
    assert.equal(retried.written, 1);
    assert.equal(calls, 2, '下一轮应真正重试');
    assert.equal(extractor.status()[0].buffered, 0);
    assert.equal(extractor.status()[0].watermark, 'a1');
    extractor.dispose();
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});
