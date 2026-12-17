/**
 * 自动提取规则 + inbox 存储的回归测试。
 *
 * 提取层最容易出的两类错：把不该记的写进去（污染库）、把该记的漏掉（白干）。
 * 这里把过滤边界、去重规则、inbox 的合并与状态流转都钉住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildExtractPrompt,
  parseExtractOutput,
  filterCandidates,
  dedupeAgainst,
  renderTranscript,
  toRememberCandidate,
} from '../dist/core/extract-rules.js';
import {
  readInbox, appendInbox, writeInbox, updateInboxStatus, removeInbox, pendingOf,
} from '../dist/storage/inbox.js';

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'dsh-memory-extract-'));
}

test('prompt：空对话直接拒绝', () => {
  assert.throws(() => buildExtractPrompt(''), TypeError);
  assert.throws(() => buildExtractPrompt('   '), TypeError);
  const text = buildExtractPrompt('用户: 以后回复都用中文');
  assert.ok(text.includes('以后回复都用中文'));
  assert.ok(text.includes('JSON'));
});

test('解析：纯 JSON 数组', () => {
  const out = parseExtractOutput('[{"topic":"语言","summary":"回复一律用中文","tags":["约定"],"confidence":"高","reason":"明确要求"}]');
  assert.equal(out.length, 1);
  assert.equal(out[0].topic, '语言');
});

test('解析：代码块包裹 + 前后废话', () => {
  const out = parseExtractOutput('好的，结果如下：\n```json\n[{"topic":"a","summary":"bbbbbbbb"}]\n```\n以上。');
  assert.equal(out.length, 1);
});

test('解析：坏输入返回空数组而不是抛错', () => {
  assert.deepEqual(parseExtractOutput('not json'), []);
  assert.deepEqual(parseExtractOutput('[{"topic":'), []);
  assert.deepEqual(parseExtractOutput(undefined), []);
});

test('过滤：敏感与一次性内容被丢弃', () => {
  const kept = filterCandidates([
    { topic: '偏好', summary: '用户喜欢简洁的回复风格', tags: [], confidence: '高', reason: '多次强调' },
    // 敏感判定改成形态式后，`sk-xxx` 这种占位符不再算密钥（见 fix-extract-privacy.test.mjs），
    // 这里用真实形态的 sk- 密钥来钉住「敏感内容被丢弃」。
    { topic: '密钥', summary: 'API key 是 sk-live-xxxxxxxxxxxxxxxx', tags: [], confidence: '高', reason: '' },
    { topic: '路径', summary: 'C:\\Users\\me\\file.txt', tags: [], confidence: '高', reason: '' },
    { topic: '短', summary: '好的', tags: [], confidence: '高', reason: '' },
    { topic: '低置信', summary: '可能喜欢蓝色吧也许', tags: [], confidence: '低', reason: '' },
  ]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].topic, '偏好');
});

test('过滤：超过上限截断', () => {
  const many = Array.from({ length: 10 }, (_, i) => ({
    topic: `主题${i}`, summary: `这是第 ${i} 条足够长的摘要内容`, tags: [], confidence: '高', reason: '',
  }));
  const kept = filterCandidates(many, { maxCandidates: 3, minSummaryChars: 8, maxSummaryChars: 180 });
  assert.equal(kept.length, 3);
});

test('去重：同 topic 不同值放行（D1 允许覆盖），同值/不同主题摘要包含才算重复', () => {
  const existing = [
    { topic: '回复语言', summary: '回复一律使用中文' },
    { topic: '发布方式', summary: '团队采用灰度发布流程' },
  ];
  const candidates = [
    // D1：同一最终 key 但值不同 → 放行给写入路径按最新覆盖（更新已有记忆）
    { topic: '回复语言', summary: '完全不同的内容也要被 topic 命中' },
    // 同一最终 key 且值相同 → 跳过
    { topic: '回复语言', summary: '回复一律使用中文' },
    // 不同 key、摘要包含关系 → 跳过
    { topic: '部署', summary: '灰度发布流程' },
    { topic: '命名', summary: '用户希望用节气给助手取名' },
  ];
  const kept = dedupeAgainst(candidates, existing);
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map(item => item.topic), ['回复语言', '命名']);
  assert.equal(kept[0].summary, '完全不同的内容也要被 topic 命中');
});

test('对话渲染：只取 user/assistant 的文本块', () => {
  const text = renderTranscript([
    { role: 'user', content: [{ type: 'text', text: '记住我用中文' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'x' }, { type: 'text', text: '好的' }] },
    { role: 'tool', content: [{ type: 'text', text: '工具输出不该进来' }] },
  ]);
  assert.ok(text.includes('用户: 记住我用中文'));
  assert.ok(text.includes('助手: 好的'));
  assert.ok(!text.includes('工具输出不该进来'));
});

test('inbox：写入、读取、追加合并同 topic', async () => {
  const dir = await tempDir();
  try {
    await appendInbox(dir, { topic: '语言', summary: '用中文', tags: [], confidence: '高', reason: '', source: {}, status: 'pending' });
    let entries = await readInbox(dir);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id.length > 2, true);

    await appendInbox(dir, { topic: '语言', summary: '一律用中文回复', tags: [], confidence: '高', reason: '', source: {}, status: 'pending' });
    entries = await readInbox(dir);
    assert.equal(entries.length, 1, '同 topic 应合并而不是新增');
    assert.equal(entries[0].summary, '一律用中文回复');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('inbox：状态流转与删除', async () => {
  const dir = await tempDir();
  try {
    const { entry } = await appendInbox(dir, { topic: 'a', summary: 'bbbbbbbbbb', tags: [], confidence: '高', reason: '', source: {}, status: 'pending' });
    assert.equal((await pendingOf(await readInbox(dir))).length, 1);

    await updateInboxStatus(dir, entry.id, 'accepted');
    assert.equal((await pendingOf(await readInbox(dir))).length, 0);

    assert.equal(await removeInbox(dir, entry.id), true);
    assert.equal(await removeInbox(dir, entry.id), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('inbox：坏行拒绝解析而不是静默跳过', async () => {
  const dir = await tempDir();
  try {
    await writeInbox(dir, []);
    await rm(join(dir, 'inbox.md')).catch(() => undefined);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'inbox.md'), 'not-json\n', 'utf8');
    await assert.rejects(() => readInbox(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('候选转正式库契约：标签补齐到 3–6 个，换行压平', () => {
  const candidate = toRememberCandidate({
    topic: '发布方式', summary: '改包后\n要同步升版本', tags: ['交付'], confidence: '高', reason: '用户说的',
  });
  assert.equal(candidate.key, '发布方式');
  assert.equal(candidate.value, '改包后 要同步升版本');
  assert.equal(candidate.tags[0], '交付');
  assert.ok(candidate.tags.length >= 3 && candidate.tags.length <= 6);
  assert.equal(candidate.pin, false);
  assert.equal(candidate.event_at, null);
  assert.equal(toRememberCandidate({ topic: 'x', summary: 'y', tags: [], confidence: '低' }).confidence, '低');
  assert.equal(toRememberCandidate(null).key, '');
});
