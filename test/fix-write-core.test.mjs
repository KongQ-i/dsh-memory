/**
 * 写入审计第 1/2/4 批主链路回归（lead）：
 * H1 更新+搬移正文、H4 pending 满拒新、H3 隔离与留痕同事务、H2 命中锁/迟到/坏分片、
 * H5 自动导入标记、L1 锁等待、M5 事务预检/恢复/保留期、L6 锁代际令牌与墙钟回拨。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { hashContent, transactionFileStem } from '../dist/core/journal.js';
import { serializeIndexTable, serializeBodyLine, parseBodyDocument, serializePendingLine } from '../dist/storage/format.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { importCandidatesBatch } from '../dist/storage/import-batch.js';
import { safeSessionId } from '../dist/security/policy.js';
import { readPending, writePending } from '../dist/storage/pending-store.js';
import { appendHitLine, readHitShard, readDrainedLedger } from '../dist/storage/hits.js';
import { recordInjectedHits } from '../dist/adapters/hit-recorder.js';
import {
  acquireLock, releaseLock, heartbeatLock, isHeldBy, isLockStale, parseLockRecord,
  withArchiveLock,
} from '../dist/storage/lock.js';
import {
  applyTransaction, prepareTransaction, recoverBeforeWrite, readCursorHour,
} from '../dist/storage/transaction.js';
import { recoverTransactions } from '../dist/storage/transaction.js';
import { pruneRetention } from '../dist/storage/retention.js';
import { autoImportOnFirstRun, AUTO_IMPORT_MARKER } from '../dist/plugin/auto-import.js';

const NOW = '2026-12-17T10:20:00.000Z';
const HOUR = '2026-12-17T10:00:00.000Z';
const HOUR_KEY = '2026-12-17-10';
const OLD = '2026-01-01T00:00:00.000Z';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const workdir = prefix => mkdtemp(join(tmpdir(), prefix));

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
    id: item.id, key: item.topic, value: item.summary, reason: '原因',
    tags: item.tags, eventAt: null, observedAt: OLD, updatedAt: OLD,
    ...over,
  };
}
function candidate(key, value, tags = ['a', 'b', 'c']) {
  return { key, value, reason: '测试', tags, confidence: '高', pin: false, event_at: null };
}
async function seedVault(root, entries, bodies = null) {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
  const facts = [];
  const faded = [];
  for (const item of entries) {
    const body = (bodies && bodies[item.id]) || bodyOf(item);
    const file = item.file || (item.zone === 'faded' ? 'faded.md' : 'facts.md');
    (file === 'faded.md' ? faded : facts).push(serializeBodyLine(body));
  }
  if (facts.length > 0) await writeFile(join(root, 'facts.md'), `${facts.join('\n')}\n`, 'utf8');
  if (faded.length > 0) await writeFile(join(root, 'faded.md'), `${faded.join('\n')}\n`, 'utf8');
}

// ---------------------------------------------------------------- H1

test('H1 同轮更新 + 冷区强命中复活：正文与 INDEX 都是新值并搬到 facts.md', async () => {
  const root = await workdir('dsh-write-h1-revive-');
  try {
    const old = entry({
      id: 'm-1', file: 'faded.md', zone: 'faded', lastReinforcedAt: OLD, rep: 3,
      fadedAt: OLD, topic: '回复语言', summary: '旧值内容',
    });
    await seedVault(root, [old]);
    await appendHitLine(root, {
      session: 's1', id: 'm-1', injectedAt: HOUR, match: 'exact', score: 2, clue: 'strong', stage: 'confirmed',
    });
    const outcome = await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h1a`, counts: {},
      config: resolveConfig({ protect_hours: 0 }),
      candidates: [candidate('回复语言', '新值内容')],
    });
    assert.equal(outcome.archive.counts.updated, 1);
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('新值内容'));
    assert.ok(!index.includes('旧值内容'));
    const facts = await readFile(join(root, 'facts.md'), 'utf8');
    assert.ok(facts.includes('新值内容'), '复活搬移必须带上本轮更新后的正文');
    assert.ok(!facts.includes('旧值内容'));
    const faded = await readFile(join(root, 'faded.md'), 'utf8').catch(() => '');
    assert.ok(!faded.includes('新值内容') && !faded.includes('旧值内容'));
    const bodies = parseBodyDocument(facts);
    assert.equal(bodies.find(item => item.id === 'm-1').value, '新值内容');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H1 同轮更新 + 自愈搬移（区与正文文件不一致）保留新正文', async () => {
  const root = await workdir('dsh-write-h1-heal-');
  try {
    const broken = entry({
      id: 'm-heal0000001', file: 'faded.md', zone: 'hot', lastReinforcedAt: OLD,
      fadedAt: null, topic: '主题', summary: '旧正文',
    });
    await seedVault(root, [broken]);
    const outcome = await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h1b`, counts: {},
      config: resolveConfig({ protect_hours: 0 }),
      candidates: [candidate('主题', '新正文')],
    });
    assert.equal(outcome.archive.counts.updated, 1);
    const facts = await readFile(join(root, 'facts.md'), 'utf8');
    assert.ok(facts.includes('新正文'));
    assert.ok(!facts.includes('旧正文'));
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('新正文'));
    assert.ok(/m-heal0000001[^\n]*\| facts\.md \|/.test(index));
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H1 同轮更新 + 拥挤移冷：搬到 faded.md 的是新值而不是旧值', async () => {
  const root = await workdir('dsh-write-h1-crowded-');
  try {
    const target = entry({
      id: 'm-crowd000001', file: 'facts.md', zone: 'hot', lastReinforcedAt: OLD,
      topic: '配色', summary: '旧配色',
    });
    const other = entry({
      id: 'm-crowd000002', file: 'facts.md', zone: 'hot', lastReinforcedAt: '2025-01-01T00:00:00.000Z',
      topic: '其它', summary: '其它旧值',
    });
    await seedVault(root, [target, other]);
    const outcome = await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h1c`, counts: {},
      config: resolveConfig({
        protect_hours: 0, index_max_rows: 1, crowded_demote_rows: 5,
        memory_max_entries: 10, facts_max_lines: 5, faded_max_lines: 5,
      }),
      candidates: [candidate('配色', '新配色')],
    });
    assert.equal(outcome.archive.counts.updated, 1);
    assert.ok(outcome.archive.transitions.some(item => item.id === 'm-crowd000001' && item.kind === 'crowded'));
    const faded = await readFile(join(root, 'faded.md'), 'utf8');
    assert.ok(faded.includes('新配色'), '移冷后的正文必须是新值');
    assert.ok(!faded.includes('旧配色'));
    assert.ok(faded.includes('其它旧值'), '同轮被拥挤降级的另一条正文也在 faded.md');
    const facts = await readFile(join(root, 'facts.md'), 'utf8').catch(() => '');
    assert.ok(!facts.includes('新配色') && !facts.includes('旧配色'), '已搬走的正文不得留在 facts.md');
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('新配色'));
    assert.match(await readFile(join(root, 'reconcile.log'), 'utf8'), /update m-crowd000001 key=配色 old=旧配色/);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- H4

test('H4 pending 满：remember 返回 rejected + pending_full，旧队列原样保留并留痕', async () => {
  const root = await workdir('dsh-write-h4-remember-');
  try {
    const config = resolveConfig({ max_pending_rows: 2, new_per_hour: 0, new_per_day: 0 });
    const first = await rememberCandidate(root, candidate('旧主题一', '旧内容一'), { now: NOW, runId: 'h4-1', config });
    const second = await rememberCandidate(root, candidate('旧主题二', '旧内容二'), { now: NOW, runId: 'h4-2', config });
    assert.equal(first.kind, 'deferred');
    assert.equal(second.kind, 'deferred');
    const before = await readPending(root);
    const third = await rememberCandidate(root, candidate('新来的', '新候选内容'), { now: NOW, runId: 'h4-3', config });
    assert.equal(third.kind, 'rejected');
    assert.equal(third.reason, 'pending_full');
    assert.equal(third.id, null);
    const after = await readPending(root);
    assert.deepEqual(after.map(row => row.candidate.key), before.map(row => row.candidate.key), '旧队列不能少一条');
    assert.ok(!after.some(row => row.candidate.key === '新来的'));
    const log = await readFile(join(root, 'reconcile.log'), 'utf8');
    assert.match(log, /pending-full rejected=1 runId=h4-3/);
    assert.equal(existsSync(join(root, 'INDEX.md')), false, '被拒候选不得写正式库');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H4 pending 满：批量导入返回 rejected 计数，不覆盖旧队列', async () => {
  const root = await workdir('dsh-write-h4-import-');
  try {
    await mkdir(root, { recursive: true });
    const queued = {
      candidate: candidate('旧排队', '旧排队内容'),
      status: { kind: 'queued' }, queuedAt: NOW, session: 'archive', runId: 'old-run',
    };
    await writePending(root, [queued]);
    const config = resolveConfig({ max_pending_rows: 1, new_per_hour: 0, new_per_day: 0 });
    const outcome = await importCandidatesBatch(root, [
      candidate('新主题一', '新内容一'), candidate('新主题二', '新内容二'),
    ], { now: NOW, runId: 'h4-import', config });
    assert.equal(outcome.created, 0);
    assert.equal(outcome.deferred, 0);
    assert.equal(outcome.rejected, 2);
    const pending = await readPending(root);
    assert.deepEqual(pending.map(row => row.candidate.key), ['旧排队']);
    assert.match(await readFile(join(root, 'reconcile.log'), 'utf8'), /pending-full rejected=2 runId=h4-import/);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- H3

test('H3 坏 pending 隔离 + 同轮更新：一次事务完整落盘，不再自冲突转人工', async () => {
  const root = await workdir('dsh-write-h3-');
  try {
    const existing = entry({ id: 'm-keep0000001', topic: '主题', summary: '旧值' });
    await seedVault(root, [existing]);
    const badRow = {
      candidate: candidate('坏]键', '坏行内容'),
      status: { kind: 'queued' }, queuedAt: NOW, session: 'archive', runId: 'bad-run',
    };
    await writeFile(join(root, 'pending.md'), `${serializePendingLine(badRow)}\n`, 'utf8');
    const outcome = await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h3`, counts: {},
      config: resolveConfig({ protect_hours: 0 }),
      candidates: [candidate('主题', '新值')],
    });
    assert.equal(outcome.archive.counts.updated, 1);
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('新值'));
    const facts = await readFile(join(root, 'facts.md'), 'utf8');
    assert.ok(facts.includes('新值'));
    assert.ok(!facts.includes('旧值'), '正文不能停留在旧值');
    assert.equal((await readPending(root)).length, 0);
    const log = await readFile(join(root, 'reconcile.log'), 'utf8');
    assert.match(log, /pending-quarantine key=坏\]键 runId=bad-run/);
    assert.match(log, /update m-keep0000001 key=主题 old=旧值/);
    assert.equal(await readCursorHour(root), HOUR);
    // 重跑同小时（幂等重试）不得重复追加隔离行，也不得再报冲突。
    await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h3`, counts: {},
      config: resolveConfig({ protect_hours: 0 }),
    });
    assert.equal((await readFile(join(root, 'reconcile.log'), 'utf8')).match(/pending-quarantine/g).length, 1);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- H2

test('H2 injected 命中走归档锁：锁被短时占用会等待并成功，不并发写分片', async () => {
  const root = await workdir('dsh-write-h2-lock-');
  try {
    await mkdir(root, { recursive: true });
    const lockDir = join(root, '.lock');
    const now = new Date().toISOString();
    const holder = await acquireLock(lockDir, {
      runId: 'holder-1', pid: process.pid, acquiredAt: now, heartbeatAt: now,
    }, now, 90);
    assert.equal(holder.ok, true);
    const pending = recordInjectedHits(root, 'session-A', new Date().toISOString(), [
      { id: 'm-aaa00000001', score: 1, match: 'exact', clue: 'normal' },
    ]);
    await sleep(120);
    assert.equal(existsSync(join(root, 'hits')), false, '持锁期间 injected 命中不得写分片');
    await releaseLock(lockDir, 'holder-1');
    assert.equal(await pending, 1, '锁释放后等待中的命中写入应成功');
    // 读取刚写下的分片（按实际记录小时键），确认一条命中。
    const sessions = await readdir(join(root, 'hits'));
    const hashed = safeSessionId('session-A');
    assert.ok(sessions.includes(hashed), `命中分片目录应为 safeSessionId 哈希，实际：${sessions.join(',')}`);
    const shardDir = join(root, 'hits', hashed);
    const files = await readdir(shardDir);
    assert.ok(files.some(name => /^\d{4}-\d{2}-\d{2}-\d{2}\.log$/.test(name)), files.join(','));
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H2 injected 命中锁忙超时：有界等待后放弃并返回 0，不无限阻塞', async () => {
  const root = await workdir('dsh-write-h2-timeout-');
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    await mkdir(root, { recursive: true });
    const lockDir = join(root, '.lock');
    const now = new Date().toISOString();
    assert.equal((await acquireLock(lockDir, {
      runId: 'holder-2', pid: process.pid, acquiredAt: now, heartbeatAt: now,
    }, now, 90)).ok, true);
    const started = Date.now();
    const written = await recordInjectedHits(root, 'session-A', new Date().toISOString(), [
      { id: 'm-aaa00000001', score: 1, match: 'exact', clue: 'normal' },
    ]);
    assert.equal(written, 0);
    assert.ok(Date.now() - started >= 1800, '应在约 2 秒的预算内等待后再放弃');
    assert.ok(warnings.some(line => line.includes('[dsh-memory][hit]') && line.includes('放弃写入')), '丢弃必须有可见告警');
    assert.equal(existsSync(join(root, 'hits')), false);
    await releaseLock(lockDir, 'holder-2');
  }
  finally {
    console.warn = originalWarn;
    await rm(root, { recursive: true, force: true });
  }
});

test('H2 迟到命中归入当前归档时段：强化生效且旧分片被消费', async () => {
  const root = await workdir('dsh-write-h2-late-');
  try {
    const item = entry({ id: 'm-late0000001', topic: '主题', summary: '摘要', rep: 0, lastReinforcedAt: OLD });
    await seedVault(root, [item]);
    // 历史小时（06 点）才记上的命中，归档 10 点时把它归到本轮处理。
    await appendHitLine(root, {
      session: 'session-A', id: 'm-late0000001', injectedAt: '2026-12-17T06:10:00.000Z',
      match: 'exact', score: 2, clue: 'normal', stage: 'confirmed',
    });
    const outcome = await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h2late`, counts: {},
      config: resolveConfig({ protect_hours: 0 }),
    });
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.match(index, /m-late0000001/);
    const { readIndex } = await import('../dist/storage/repository.js');
    const [reloaded] = await readIndex(root);
    assert.equal(reloaded.rep, 1, '迟到命中必须产生强化');
    assert.ok(outcome.consumedShards.includes('session-A/2026-12-17-06'));
    const consumed = await readdir(join(root, 'hits', 'consumed', 'session-A'));
    assert.ok(consumed.includes('2026-12-17-06.log'));
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H2 已提交归档未搬移分片：凭 drained 账本只补搬移，不重复强化（M5b）', async () => {
  const root = await workdir('dsh-write-h2-drained-');
  try {
    const item = entry({ id: 'm-drain000001', topic: '主题', summary: '摘要', rep: 0, lastReinforcedAt: OLD });
    await seedVault(root, [item]);
    await appendHitLine(root, {
      session: 'session-A', id: 'm-drain000001', injectedAt: HOUR,
      match: 'exact', score: 2, clue: 'strong', stage: 'confirmed',
    });
    await writeFile(join(root, 'hits', '.drained.json'), `${JSON.stringify(['session-A/' + HOUR_KEY])}\n`, 'utf8');
    await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h2drain`, counts: {},
      config: resolveConfig({ protect_hours: 0 }),
    });
    const { readIndex } = await import('../dist/storage/repository.js');
    const [reloaded] = await readIndex(root);
    assert.equal(reloaded.rep, 0, '账本已记过的分片绝不能再次强化');
    const consumed = await readdir(join(root, 'hits', 'consumed', 'session-A'));
    assert.ok(consumed.includes(`${HOUR_KEY}.log`), '残留分片应被幂等补搬移');
    assert.equal((await readDrainedLedger(root)).keys.size, 0, '搬移完成后账本条目应清掉');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('H2 坏分片隔离告警：其他会话照常强化、其他小时继续归档，隔离件不含原文', async () => {
  const root = await workdir('dsh-write-h2-badshard-');
  try {
    const good = entry({ id: 'm-good0000001', topic: '主题', summary: '摘要', rep: 0, lastReinforcedAt: OLD });
    const later = entry({ id: 'm-later000001', topic: '其它', summary: '另一个值', rep: 0, lastReinforcedAt: OLD });
    await seedVault(root, [good, later]);
    await appendHitLine(root, {
      session: 'session-good', id: 'm-good0000001', injectedAt: HOUR,
      match: 'exact', score: 2, clue: 'strong', stage: 'confirmed',
    });
    await mkdir(join(root, 'hits', 'session-bad'), { recursive: true });
    await writeFile(join(root, 'hits', 'session-bad', `${HOUR_KEY}.log`), 'broken-line-with-sensitive-text\n', 'utf8');
    const outcome = await runHourlyArchive(root, {
      hour: HOUR, now: NOW, clockStable: true, runId: `${HOUR}#h2bad`, counts: {},
      config: resolveConfig({ protect_hours: 0 }),
    });
    assert.ok(outcome.quarantinedShards.includes(`session-bad/${HOUR_KEY}`));
    const { readIndex } = await import('../dist/storage/repository.js');
    const entries = await readIndex(root);
    assert.equal(entries.find(item => item.id === 'm-good0000001').rep, 1, '正常分片照常强化');
    const quarantined = join(root, 'hits', 'quarantine', 'session-bad', `${HOUR_KEY}.log`);
    assert.ok(existsSync(quarantined), '坏分片必须被移入隔离区');
    assert.equal(existsSync(join(root, 'hits', 'session-bad', `${HOUR_KEY}.log`)), false);
    const reason = JSON.parse(await readFile(`${quarantined}.reason.json`, 'utf8'));
    assert.equal(reason.session, 'session-bad');
    assert.ok(!JSON.stringify(reason).includes('broken-line-with'), '隔离说明不得记录坏分片原文');
    const log = await readFile(join(root, 'reconcile.log'), 'utf8');
    assert.match(log, /shard-quarantine session=session-bad hour=2026-12-17-10/);
    assert.ok(!log.includes('broken-line-with'), '告警也不得记录坏分片原文');
    // 下一小时照常归档，不被坏分片冻结。
    const next = await runHourlyArchive(root, {
      hour: '2026-12-17T11:00:00.000Z', now: '2026-12-17T11:20:00.000Z', clockStable: true,
      runId: '2026-12-17T11:00:00.000Z#next', counts: {}, config: resolveConfig({ protect_hours: 0 }),
    });
    assert.equal(next.archive.counts.created, 0);
    assert.equal(await readCursorHour(root), '2026-12-17T11:00:00.000Z');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- H5 / L1

test('H5 自动导入失败不写今日完成标记，修复后同日可重试，成功后当天不再重复', async () => {
  const root = await workdir('dsh-write-h5-import-');
  const home = await workdir('dsh-write-h5-home-');
  try {
    await mkdir(root, { recursive: true });
    const sourceDir = join(home, '.claude', 'projects', 'p1', 'memory');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(sourceDir, 'note.md'), '# 导入偏好\n\n用户希望所有回复都用简体中文并且先给结论。\n', 'utf8');
    // facts.md 被同名目录占住：首轮导入写入失败。
    await mkdir(join(root, 'facts.md'), { recursive: true });
    const config = resolveConfig({});
    const now = new Date('2026-12-17T10:20:00.000Z');
    const first = await autoImportOnFirstRun(root, config, home, now);
    assert.equal(first.ran, true);
    assert.equal(first.marked, false);
    assert.ok((first.failed ?? 0) >= 1);
    const failedMarker = JSON.parse(await readFile(join(root, AUTO_IMPORT_MARKER), 'utf8'));
    assert.equal(failedMarker.lastRunDay, '', '失败不得写今日完成标记');
    assert.equal(failedMarker.ok, false);
    assert.equal(failedMarker.lastAttemptDay, '2026-12-17');
    // 同日修复后再次调用：因为 lastRunDay 不是今天，会重试并成功。
    await rm(join(root, 'facts.md'), { recursive: true, force: true });
    const second = await autoImportOnFirstRun(root, config, home, now);
    assert.equal(second.ran, true);
    assert.equal(second.marked, true);
    assert.equal(second.imported, 1);
    const okMarker = JSON.parse(await readFile(join(root, AUTO_IMPORT_MARKER), 'utf8'));
    assert.equal(okMarker.lastRunDay, '2026-12-17');
    // 当天再调用直接跳过。
    const third = await autoImportOnFirstRun(root, config, home, now);
    assert.equal(third.ran, false);
    assert.equal(third.reason, 'already-ran-today');
  }
  finally {
    await rm(root, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('L1 短写锁等待：归档锁被短暂持有时 remember 等待后成功，不再立即失败', async () => {
  const root = await workdir('dsh-write-l1-wait-');
  try {
    await mkdir(root, { recursive: true });
    const now = new Date().toISOString();
    const lockDir = join(root, '.lock');
    assert.equal((await acquireLock(lockDir, {
      runId: 'brief-holder', pid: process.pid, acquiredAt: now, heartbeatAt: now,
    }, now, 90)).ok, true);
    const pending = rememberCandidate(root, candidate('等待写入', '锁释放后写进去'), {
      now: new Date().toISOString(), runId: 'remember-wait', config: resolveConfig({}),
    });
    await sleep(150);
    assert.equal(await releaseLock(lockDir, 'brief-holder'), true);
    const outcome = await pending;
    assert.equal(outcome.kind, 'created');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- M5

test('M5a applyTransaction 先全量预检：后一个目标冲突时不写任何前置文件', async () => {
  const root = await workdir('dsh-write-m5a-preflight-');
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'a.md'), 'A0', 'utf8');
    await writeFile(join(root, 'b.md'), 'B0', 'utf8');
    const outcome = await applyTransaction(root, {
      runId: 'preflight-test', hour: HOUR, archiveVersion: '1',
      operations: [
        { sequence: 1, phase: 'report', target: 'a.md', beforeHash: hashContent('A0'), afterHash: hashContent('A1'), payload: 'A1' },
        { sequence: 2, phase: 'report', target: 'b.md', beforeHash: hashContent('不属于当前内容的旧值'), afterHash: hashContent('B1'), payload: 'B1' },
      ],
    });
    assert.equal(outcome.status, 'reconcile');
    assert.equal(outcome.reconciled, 'b.md');
    assert.equal(outcome.written, 0);
    assert.equal(await readFile(join(root, 'a.md'), 'utf8'), 'A0', '预检冲突前不得先写 a.md');
    assert.equal(await readFile(join(root, 'b.md'), 'utf8'), 'B0');
    assert.match(await readFile(join(root, 'reconcile.log'), 'utf8'), /preflight-test b\.md/);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M5a applyTransaction 中途锁丢失：立即停止后续写入并留下 reconcile 证据', async () => {
  const root = await workdir('dsh-write-m5a-lock-');
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'a.md'), 'A0', 'utf8');
    await writeFile(join(root, 'b.md'), 'B0', 'utf8');
    let checks = 0;
    await assert.rejects(() => applyTransaction(root, {
      runId: 'lock-lost-test', hour: HOUR, archiveVersion: '1',
      operations: [
        { sequence: 1, phase: 'report', target: 'a.md', beforeHash: hashContent('A0'), afterHash: hashContent('A1'), payload: 'A1' },
        { sequence: 2, phase: 'report', target: 'b.md', beforeHash: hashContent('B0'), afterHash: hashContent('B1'), payload: 'B1' },
      ],
    }, {
      assertHeld: async () => {
        checks += 1;
        if (checks >= 2)
          throw new Error('归档锁已被其他进程抢占');
      },
    }), /归档锁已被其他进程抢占/);
    assert.equal(await readFile(join(root, 'a.md'), 'utf8'), 'A1');
    assert.equal(await readFile(join(root, 'b.md'), 'utf8'), 'B0', '丢锁后不得继续写第二个文件');
    assert.match(await readFile(join(root, 'reconcile.log'), 'utf8'), /lock-lost/);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M5a 普通写入口先恢复未决事务，不在半状态上叠加；cursor 不被普通写推进', async () => {
  const root = await workdir('dsh-write-m5a-recover-');
  try {
    await mkdir(root, { recursive: true });
    const oldEntry = entry({ id: 'm-old00000001', topic: '旧主题', summary: '旧摘要' });
    const oldIndex = serializeIndexTable([oldEntry]);
    const oldBody = `${serializeBodyLine(bodyOf(oldEntry))}\n`;
    await prepareTransaction(root, {
      runId: 'crashed-remember', hour: HOUR, archiveVersion: '1',
      operations: [
        { sequence: 1, phase: 'index', target: 'INDEX.md', beforeHash: hashContent(null), afterHash: hashContent(oldIndex), payload: oldIndex },
        { sequence: 2, phase: 'body', target: 'facts.md', beforeHash: hashContent(null), afterHash: hashContent(oldBody), payload: oldBody },
      ],
    });
    assert.ok((await readdir(join(root, '.txn'))).some(name => name.endsWith('.jsonl')));
    const outcome = await rememberCandidate(root, candidate('新主题', '新摘要内容'), {
      now: NOW, runId: 'after-crash', config: resolveConfig({}),
    });
    assert.equal(outcome.kind, 'created');
    const index = await readFile(join(root, 'INDEX.md'), 'utf8');
    assert.ok(index.includes('旧主题'), '未决事务应先恢复');
    assert.ok(index.includes('新主题'), '恢复后的库上继续正常写入');
    const facts = await readFile(join(root, 'facts.md'), 'utf8');
    assert.ok(facts.includes('旧摘要') && facts.includes('新摘要内容'));
    assert.equal(await readCursorHour(root), null, '恢复的普通写事务与本次写都不得推进 cursor');
    assert.deepEqual((await readdir(join(root, '.txn'))).filter(name => name.endsWith('.jsonl')), []);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M5a 恢复遇到人工冲突时普通写入口拒绝继续写，不覆盖未知内容', async () => {
  const root = await workdir('dsh-write-m5a-conflict-');
  try {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'facts.md'), '别处写入的未知内容\n', 'utf8');
    await prepareTransaction(root, {
      runId: 'conflict-txn', hour: HOUR, archiveVersion: '1',
      operations: [{
        sequence: 1, phase: 'body', target: 'facts.md',
        beforeHash: hashContent(null), afterHash: hashContent('恢复写入\n'), payload: '恢复写入\n',
      }],
    });
    await assert.rejects(() => rememberCandidate(root, candidate('新主题', '新内容'), {
      now: NOW, runId: 'blocked-write', config: resolveConfig({}),
    }), /待人工处理的事务冲突/);
    assert.equal(await readFile(join(root, 'facts.md'), 'utf8'), '别处写入的未知内容\n');
    assert.equal(existsSync(join(root, 'INDEX.md')), false);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('M5b 保留期清理旧格式/归档 .done 前先推进 cursor，不留下已删标记+旧 cursor', async () => {
  const root = await workdir('dsh-write-m5b-prune-');
  try {
    const txn = join(root, '.txn');
    await mkdir(txn, { recursive: true });
    const hour = '2026-11-01T10:00:00.000Z';
    const stem = transactionFileStem(hour, '1');
    // 旧格式：只有 .jsonl 与 .done，没有 .meta（旧版已提交归档）。
    await writeFile(join(txn, `${stem}.jsonl`), '{}\n', 'utf8');
    await writeFile(join(txn, `${stem}.done`), '{}\n', 'utf8');
    const old = new Date(Date.parse(NOW) - 30 * 86_400_000);
    await utimes(join(txn, `${stem}.jsonl`), old, old);
    await utimes(join(txn, `${stem}.done`), old, old);
    const removed = await pruneRetention(root, resolveConfig({ snapshot_keep_h: 48 }), NOW);
    assert.ok(removed.journals >= 2);
    assert.equal(await readCursorHour(root), hour, '删除已提交归档 .done 前必须把 cursor 推进到该小时');
    const left = await readdir(txn);
    assert.ok(!left.includes(`${stem}.done`) && !left.includes(`${stem}.jsonl`));
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- L6

test('L6 锁代际 token：同 runId 旧持有者不能续期/释放新锁；墙钟回拨不误判丢锁', async () => {
  const root = await workdir('dsh-write-l6-lock-');
  try {
    await mkdir(root, { recursive: true });
    const lockDir = join(root, '.lock');
    const now = '2026-12-17T10:00:00.000Z';
    const base = { runId: 'same-run', pid: process.pid, acquiredAt: now, heartbeatAt: now };
    assert.equal((await acquireLock(lockDir, base, now, 90)).ok, true);
    const first = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
    assert.ok(typeof first.token === 'string' && first.token.length >= 8, '落盘记录必须带代际令牌');
    const wrong = '00000000-0000-0000-0000-000000000000';
    assert.equal(await releaseLock(lockDir, 'same-run', wrong), false);
    assert.equal(await heartbeatLock(lockDir, 'same-run', '2026-12-17T10:00:30.000Z', wrong), null);
    assert.equal(await isHeldBy(lockDir, 'same-run', wrong), false);
    assert.equal(await isHeldBy(lockDir, 'same-run', first.token), true);
    // 墙钟回拨：心跳时间早于记录里的 heartbeatAt，不抛错、也不回退记录。
    const rolled = await heartbeatLock(lockDir, 'same-run', '2026-12-17T09:59:00.000Z', first.token);
    assert.ok(rolled !== null);
    assert.equal(rolled.heartbeatAt, now, '墙钟回拨期间不得把心跳时间写回去');
    const advanced = await heartbeatLock(lockDir, 'same-run', '2026-12-17T10:00:30.000Z', first.token);
    assert.equal(advanced.heartbeatAt, '2026-12-17T10:00:30.000Z');
    assert.equal(isLockStale(advanced, '2026-12-17T10:00:00.000Z', 90), false, '读取时钟早于心跳时不得误判过期');
    assert.equal(await releaseLock(lockDir, 'same-run', first.token), true);
    // 重新获取同 runId 得到新令牌；旧令牌彻底失效。
    assert.equal((await acquireLock(lockDir, base, now, 90)).ok, true);
    const second = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
    assert.notEqual(second.token, first.token);
    assert.equal(await releaseLock(lockDir, 'same-run', first.token), false);
    assert.equal(await heartbeatLock(lockDir, 'same-run', '2026-12-17T10:01:00.000Z', first.token), null);
    assert.equal(await releaseLock(lockDir, 'same-run', second.token), true);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('L6 withArchiveLock 的 assertHeld 按代际 token 校验；外部同名 runId 抢占后旧持有者失败', async () => {
  const root = await workdir('dsh-write-l6-with-');
  try {
    await mkdir(root, { recursive: true });
    const lockDir = join(root, '.lock');
    const now = new Date().toISOString();
    const result = await withArchiveLock(lockDir, {
      runId: 'shared-run', pid: process.pid, acquiredAt: now, heartbeatAt: now,
    }, { now, ttlSeconds: 90, heartbeatSeconds: 5 }, async (assertHeld) => {
      const owned = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
      // 模拟 PAXOS 极端交错：锁被回收后，新持有者用同一个 runId 拿到新 token 的锁。
      await rm(lockDir, { recursive: true, force: true });
      const later = new Date(Date.now() + 1000).toISOString();
      assert.equal((await acquireLock(lockDir, {
        runId: 'shared-run', pid: process.pid, acquiredAt: later, heartbeatAt: later,
      }, later, 90)).ok, true);
      await assert.rejects(() => assertHeld(), /归档锁已被其他进程抢占/);
      return owned.token;
    });
    assert.ok(typeof result === 'string');
    // withArchiveLock 的 finally 用旧 token 释放，不得删掉新持有者的锁。
    const still = parseLockRecord(await readFile(join(lockDir, 'owner.json'), 'utf8'));
    assert.ok(still.token && still.token !== result, '旧持有者释放不得误删新持有者的锁');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});
