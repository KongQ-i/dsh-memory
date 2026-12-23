/**
 * 2.6.0 清除/保留修复回归（三）：补跑保护（不按 mtime 误删未消费有效命中）+ 告警可见性。
 *
 * 覆盖：
 *   - cursor 落后 14 天、中间/后续小时有旧 mtime 的有效命中分片：补跑期间不删，
 *     轮到时正常消费并强化（rep=1）；48 小时补跑上限下中间小时延迟保留期清理；
 *   - 未消费分片只有 hourKey 不晚于归档水线（cursor）才算确认孤儿；水线外的有效分片受保护；
 *   - 追平水线后过期孤儿仍按保留期清理并写 hits-expired-pruned；
 *   - 熔断裁剪 warning 同时出现在 runDueArchives 结果、decay-report.md 与 .debug.log。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, utimes, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { runDueArchives } from '../dist/plugin/scheduler.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';
import { serializeIndexTable, serializeBodyLine, parseIndexTable } from '../dist/storage/format.js';
import { pruneRetention } from '../dist/storage/retention.js';
import { readCursorHour } from '../dist/storage/transaction.js';

const HOUR = 3_600_000;
const NOW = '2026-12-20T12:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const keyOf = iso => `${iso.slice(0, 10)}-${iso.slice(11, 13)}`;
const exists = async path => { try { await stat(path); return true; } catch { return false; } };
const readText = path => readFile(path, 'utf8').catch(() => null);

test('C1 落后 14 天补跑：有效命中不按 mtime 误删，轮到时正常消费并 rep=1；追平后过期孤儿清理并留审计', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-26-catchup-'));
  try {
    const config = resolveConfig({
      protect_hours: 0, fade_at_hours: 1_000_000, fade_cand_hours: 1_000_000, delete_at_hours: 2_000_000,
    });
    const hotTime = new Date(NOW_MS - 20 * 86_400_000).toISOString();
    const entries = ['m-oldhit0001', 'm-newhit0001', 'm-inject00001'].map((id, i) => ({
      id, file: 'facts.md', zone: 'hot', tags: ['测试', '普通', '标签'],
      lastReinforcedAt: hotTime, rep: 0, confidence: '中', pin: false,
      fadeCandidateAt: null, fadedAt: null, createdAt: hotTime,
      topic: `主题${i}`, summary: `摘要${id}`,
    }));
    const bodies = entries.map(e => serializeBodyLine({
      id: e.id, key: e.topic, value: `内容-${e.id}`, reason: '测试', tags: [...e.tags],
      eventAt: null, observedAt: hotTime, updatedAt: hotTime,
    }));
    await mkdir(join(root, 'hits', 'session-old'), { recursive: true });
    await mkdir(join(root, 'hits', 'session-new'), { recursive: true });
    await mkdir(join(root, 'hits', 'session-inj'), { recursive: true });
    await mkdir(join(root, 'hits', 'ghost'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
    await writeFile(join(root, 'facts.md'), `${bodies.join('\n')}\n`, 'utf8');
    await writeFile(join(root, 'cursor.json'), `${JSON.stringify({ last_hour: '2026-12-06T12:00:00.000Z' })}\n`, 'utf8');

    const oldA = new Date(Date.parse('2026-12-06T15:05:00.000Z')); // mtime >14 天前（> stream_keep_days=7）
    const oldB = new Date(Date.parse('2026-12-09T00:00:00.000Z')); // 另一有效分片的旧 mtime
    const third = '2026-12-06T15:00:00.000Z';
    const late = '2026-12-19T10:00:00.000Z';
    const shardOld = join(root, 'hits', 'session-old', `${keyOf(third)}.log`);
    const shardNew = join(root, 'hits', 'session-new', `${keyOf(late)}.log`);
    const shardInj = join(root, 'hits', 'session-inj', `${keyOf(third)}.log`);
    await writeFile(shardOld, `m-oldhit0001,${third},match=exact,score=3,clue=strong,stage=confirmed\n`, 'utf8');
    await writeFile(shardNew, `m-newhit0001,${late},match=exact,score=3,clue=normal,stage=confirmed\n`, 'utf8');
    await writeFile(shardInj, `m-inject00001,${third},match=exact,score=3,clue=strong,stage=injected\n`, 'utf8');
    for (const path of [shardOld, shardInj]) await utimes(path, oldA, oldA);
    await utimes(shardNew, oldB, oldB);
    // 归档永远不会消费的“真孤儿”（文件名不是小时键格式，listHitShards 忽略），mtime 已 >7 天
    const orphan = join(root, 'hits', 'ghost', 'expired-orphan.log');
    await writeFile(orphan, `m-oldhit0001,2026-12-07T00:00:00.000Z,match=exact,score=1,clue=normal,stage=confirmed\n`, 'utf8');
    await utimes(orphan, oldA, oldA);

    // 第一次补跑：48 小时上限，后续小时分片/孤儿必须保留
    const first = await runDueArchives(root, config, { now: NOW, clockStable: true });
    assert.equal(first.stable, true);
    assert.equal(first.hours.length, 48, '48 小时补跑上限');
    assert.ok(first.truncated > 0);
    assert.equal(first.results.every(r => r.error === undefined), true, JSON.stringify(first.results.filter(r => r.error)));
    assert.equal(await readCursorHour(root), '2026-12-08T12:00:00.000Z');
    let index = parseIndexTable(await readText(join(root, 'INDEX.md')));
    let byId = Object.fromEntries(index.map(e => [e.id, e]));
    assert.equal(byId['m-oldhit0001'].rep, 1, '旧 mtime 的有效 confirmed 分片在轮到的第一个 48h 内正常消费并强化');
    assert.equal(byId['m-inject00001'].rep, 0, 'injected 只留观测，不自动强化');
    assert.equal(byId['m-newhit0001'].rep, 0, '更晚小时的分片尚未轮到');
    assert.equal(await exists(shardOld), false, '已处理分片离开未消费目录');
    assert.equal(await exists(join(root, 'hits', 'consumed', 'session-old', `${keyOf(third)}.log`)), true);
    assert.equal(await exists(shardNew), true, '尚未轮到消费的有效分片不得按 mtime 被删');
    assert.equal(await exists(orphan), true, '补跑中间小时延迟保留期清理，孤儿此时不得删');
    const recMid = await readText(join(root, 'reconcile.log'));
    assert.ok(!recMid || !recMid.includes('hits-expired-pruned'), '水线未追平：不写 hits-expired-pruned、不删分片');

    // 水线保护（直接调用 pruneRetention 的独立场景）：cursor=12-08 12:00，12-19 10 的分片 > 水线 → 保留；
    // 水线内的确认孤儿（有效小时键 <= cursor 且 mtime 过期）仍清理并留审计。
    const oldOrphan = join(root, 'hits', 'ghost', '2026-12-07-00.log');
    await writeFile(oldOrphan, `m-unknown0001,2026-12-07T00:00:00.000Z,match=exact,score=1,clue=normal,stage=confirmed\n`, 'utf8');
    await utimes(oldOrphan, oldA, oldA);
    const midPrune = await pruneRetention(root, config, NOW);
    assert.equal(await exists(shardNew), true, '水线之外的有效分片即使 mtime 过期也受保护');
    assert.equal(await exists(oldOrphan), false, '水线内确认孤儿可直接清理');
    assert.equal(midPrune.expiredShards >= 1, true);
    assert.match(await readText(join(root, 'reconcile.log')), /hits-expired-pruned session=ghost hour=2026-12-07-00/);

    // plant 第二个非小时命名孤儿，验证它只在追平后的那轮被清理
    const orphan2 = join(root, 'hits', 'ghost', 'expired-orphan2.log');
    await writeFile(orphan2, `m-unknown0001,2026-12-07T00:00:00.000Z,match=exact,score=1,clue=normal,stage=confirmed\n`, 'utf8');
    await utimes(orphan2, oldA, oldA);

    // 继续补跑直到水线追平（每轮最多 48 小时）
    let tick = first;
    let guard = 0;
    while (tick.hours.length > 0 && guard < 20) {
      guard += 1;
      tick = await runDueArchives(root, config, { now: NOW, clockStable: true });
      assert.equal(tick.results.every(r => r.error === undefined), true, JSON.stringify(tick.results.filter(r => r.error)));
    }
    assert.ok(guard < 20);
    assert.equal(await readCursorHour(root), '2026-12-20T11:00:00.000Z', '水线追平到最后一个已结束整点');
    index = parseIndexTable(await readText(join(root, 'INDEX.md')));
    byId = Object.fromEntries(index.map(e => [e.id, e]));
    assert.equal(byId['m-oldhit0001'].rep, 1);
    assert.equal(byId['m-newhit0001'].rep, 1, '晚 14 天的有效分片轮到后正常消费并强化');
    assert.equal(byId['m-inject00001'].rep, 0);
    assert.equal(await exists(shardNew), false);
    assert.equal(await exists(orphan2), false, '追平水线后过期孤儿仍被清理');
    const rec = await readText(join(root, 'reconcile.log'));
    assert.match(rec, /hits-expired-pruned session=ghost hour=expired-orphan2/);
    assert.match(rec, /hits-expired-pruned session=ghost hour=2026-12-07-00/);
    assert.equal(await exists(join(root, 'hits', 'consumed', 'session-new', `${keyOf(late)}.log`)), false, '旧已消费分片追平后按保留期清理');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('C2 非补跑的正常逐小时路径仍执行保留期清理（追平后孤儿照常清）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-26-catchup-normal-'));
  try {
    const config = resolveConfig({ protect_hours: 0 });
    const entries = [
      { id: 'm-keep000001', file: 'facts.md', zone: 'hot', tags: ['项目', '普通', '标签'], lastReinforcedAt: NOW, rep: 0, confidence: '高', pin: true, fadeCandidateAt: null, fadedAt: null, createdAt: NOW, topic: '主题', summary: '摘要' },
    ];
    await mkdir(join(root, 'hits', 'ghost'), { recursive: true });
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
    await writeFile(join(root, 'facts.md'), `${serializeBodyLine({ id: 'm-keep000001', key: '主题', value: '摘要', reason: '', tags: ['项目', '普通', '标签'], eventAt: null, observedAt: NOW, updatedAt: NOW })}\n`, 'utf8');
    await writeFile(join(root, 'cursor.json'), `${JSON.stringify({ last_hour: '2026-12-20T10:00:00.000Z' })}\n`, 'utf8');
    const orphan = join(root, 'hits', 'ghost', 'old-orphan.log');
    await writeFile(orphan, 'garbage\n', 'utf8');
    const old = new Date(Date.parse('2026-12-01T00:00:00.000Z'));
    await utimes(orphan, old, old);
    const tick = await runDueArchives(root, config, { now: '2026-12-20T12:00:00.000Z', clockStable: true });
    assert.deepEqual(tick.hours, ['2026-12-20T11:00:00.000Z']);
    assert.equal(await exists(orphan), false);
    assert.match(await readText(join(root, 'reconcile.log')), /hits-expired-pruned session=ghost hour=old-orphan/);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('A6 调度器告警可见：熔断裁剪 warning 写入 runDueArchives 结果、decay-report.md 与 .debug.log', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-26-warn-'));
  try {
    const now = '2026-12-21T16:00:01.000Z';
    const nowMs = Date.parse(now);
    const isoAge = hours => new Date(nowMs - hours * HOUR).toISOString();
    const entries = Array.from({ length: 21 }, (_, i) => ({
      id: `m-hot${String(i).padStart(8, '0')}`,
      file: 'facts.md', zone: 'hot', tags: ['项目', '普通'], lastReinforcedAt: isoAge(1000), rep: 0,
      confidence: '高', pin: false, fadeCandidateAt: isoAge(2), fadedAt: null,
      createdAt: isoAge(2000), topic: `主题${i}`, summary: `摘要${i}`,
    }));
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
    await writeFile(join(root, 'facts.md'), entries.map(e => `${serializeBodyLine({ id: e.id, key: e.topic, value: e.summary, reason: '', tags: [...e.tags], eventAt: null, observedAt: e.createdAt, updatedAt: e.createdAt })}\n`).join(''), 'utf8');
    await writeFile(join(root, 'cursor.json'), `${JSON.stringify({ last_hour: '2026-12-21T14:00:00.000Z' })}\n`, 'utf8');
    const config = resolveConfig({ protect_hours: 24 });
    const tick = await runDueArchives(root, config, { now, clockStable: true });
    assert.deepEqual(tick.hours, ['2026-12-21T15:00:00.000Z']);
    assert.equal(tick.results.length, 1);
    assert.equal(tick.results[0].error, undefined);
    assert.equal(tick.results[0].warning, 'fuse-fade 拟21 实20 顺延1');
    // decay-report.md 可见
    const report = await readText(join(root, 'decay-report.md'));
    assert.match(report, /fuse-fade 拟21 实20 顺延1/);
    assert.match(report, /移入回收站 0/);
    // .debug.log 第 1 条为告警事件（结构化 JSON 行，带 warning 与 hour）
    const debug = await readText(join(root, '.debug.log'));
    assert.ok(debug && debug.trim() !== '', '.debug.log 必须写出告警');
    const lines = debug.trim().split('\n').map(line => JSON.parse(line));
    const warnLine = lines.find(line => line.level === 'warn' && line.data?.warning === 'fuse-fade 拟21 实20 顺延1');
    assert.ok(warnLine, '告警行含完整 warning 文案');
    assert.equal(warnLine.data.hour, '2026-12-21T15:00:00.000Z');
    // 实际生效 20 移冷 1 留热
    const idx = parseIndexTable(await readText(join(root, 'INDEX.md')));
    assert.equal(idx.filter(e => e.zone === 'faded').length, 20);
    assert.equal(idx.filter(e => e.zone === 'hot').length, 1);
    // 直接调用 runHourlyArchive 也把 warning 写进 decay-report.md（报告可见）
    const root2 = await mkdtemp(join(tmpdir(), 'dsh-26-warn2-'));
    try {
      await writeFile(join(root2, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
      await writeFile(join(root2, 'facts.md'), await readText(join(root, 'facts.md')).catch(() => ''), 'utf8');
      const outcome = await runHourlyArchive(root2, { now: '2026-12-21T16:00:01.000Z', clockStable: true, runId: 'warn-direct', counts: {}, config });
      assert.equal(outcome.archive.warning, 'fuse-fade 拟21 实20 顺延1');
      assert.match(await readText(join(root2, 'decay-report.md')), /fuse-fade 拟21 实20 顺延1/);
    }
    finally {
      await rm(root2, { recursive: true, force: true });
    }
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});
