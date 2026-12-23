/**
 * 2.6.0 清除/回收站回归（二）：真回收站、恢复/彻底清除、保留期到期逐条清除、
 * 备份/恢复/迁移一致处理、事务回滚与崩溃恢复、手工回收（先整合后腾空、结构化忙）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, chmod, utimes, symlink, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolveConfig } from '../dist/config.js';
import { runHourlyArchive } from '../dist/storage/archive-run.js';
import { serializeIndexTable, serializeBodyLine, parseIndexTable, parseBodyDocument } from '../dist/storage/format.js';
import {
  listTrash, restoreTrashEntry, purgeTrashEntry, TrashError, isTrashError, TRASH_STORE,
  parseTrashStore, serializeTrashStore, makeTrashEntry, readTrashStore,
} from '../dist/storage/trash.js';
import { pruneRetention } from '../dist/storage/retention.js';
import { createBackup, restoreBackup } from '../dist/storage/backup.js';
import { reclaimSpace, ReclaimConflictError, isReclaimConflictError } from '../dist/storage/reclaim.js';
import { acquireLock, releaseLock } from '../dist/storage/lock.js';
import { consolidateOnce } from '../dist/storage/consolidate-run.js';
import { relocateMemory } from '../dist/storage/relocate.js';
import { hashContent } from '../dist/core/journal.js';
import { prepareTransaction, recoverBeforeWrite, readCursorHour } from '../dist/storage/transaction.js';
import { createMemoryTools } from '../dist/plugin/tools.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = '2026-12-21T15:00:01.000Z';
const NOW_MS = Date.parse(NOW);
const isoAge = hours => new Date(NOW_MS - hours * HOUR).toISOString();
let seq = 0;

function mkEntry(zone, ageHours, extra = {}) {
  const id = extra.id ?? `m-${(++seq).toString(16).padStart(11, '0')}`;
  const at = isoAge(ageHours);
  return {
    id,
    file: zone === 'faded' ? 'faded.md' : 'facts.md',
    zone,
    tags: extra.tags ?? ['项目', '普通', '标签'],
    lastReinforcedAt: extra.lastReinforcedAt ?? at,
    rep: extra.rep ?? 0,
    confidence: extra.confidence ?? '高',
    pin: extra.pin ?? false,
    fadeCandidateAt: extra.fadeCandidateAt ?? null,
    fadedAt: zone === 'faded' ? (extra.fadedAt ?? isoAge(200)) : null,
    createdAt: extra.createdAt ?? at,
    topic: extra.topic ?? `主题-${id}`,
    summary: extra.summary ?? `摘要-${id}`,
  };
}
function mkBody(entry, extra = {}) {
  return {
    id: entry.id,
    key: entry.topic,
    value: extra.value ?? `正文-${entry.id}-独有内容`,
    reason: extra.reason ?? '原始理由',
    tags: [...entry.tags],
    eventAt: null,
    observedAt: entry.createdAt,
    updatedAt: extra.updatedAt ?? entry.createdAt,
  };
}
async function seed(entries, prefix = 'dsh-26-trash-') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
  const facts = [];
  const faded = [];
  for (const e of entries) {
    const body = e.bodyOverride ?? mkBody(e);
    (e.zone === 'faded' ? faded : facts).push(serializeBodyLine(body));
  }
  await writeFile(join(root, 'facts.md'), facts.length ? `${facts.join('\n')}\n` : '', 'utf8');
  await writeFile(join(root, 'faded.md'), faded.length ? `${faded.join('\n')}\n` : '', 'utf8');
  return root;
}
const readText = path => readFile(path, 'utf8').catch(() => null);
const exists = async path => { try { await stat(path); return true; } catch { return false; } };

// ================================================================ E. 自然到期进入回收站 + 恢复 + 手动彻底清除

test('E0 工具接线：memory_trash_list/restore/purge 保持只读列表、需确认彻底清除与错误码', async () => {
  const due = mkEntry('faded', 2900);
  const due2 = mkEntry('faded', 2950);
  const entries = [due, due2, ...Array.from({ length: 8 }, (_, i) => mkEntry('faded', 1000 + i))];
  const root = await seed(entries);
  try {
    const config = resolveConfig({ protect_hours: 24 });
    await runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'trash-e0', counts: {}, config });
    const tools = Object.fromEntries(createMemoryTools(root, config).map(tool => [tool.name, tool]));
    const listed = await tools.memory_trash_list.execute({});
    assert.equal(listed.ok, true);
    assert.equal(listed.total, 2);
    const listedDue = listed.entries.find(item => item.id === due.id);
    assert.ok(listedDue);
    assert.equal(listedDue.topic, due.topic);
    assert.equal('summary' in listed.entries[0], false, '列表不返回摘要/正文');
    assert.equal('value' in listed.entries[0], false);
    assert.ok(!JSON.stringify(listed).includes('正文-'));
    const unconfirmed = await tools.memory_trash_purge.execute({ id: due.id });
    assert.equal(unconfirmed.ok, false);
    assert.equal(unconfirmed.needsConfirmation, true);
    assert.equal((await listTrash(root, { config })).total, 2, '未确认不得清除');
    const restored = await tools.memory_trash_restore.execute({ id: due.id });
    assert.equal(restored.ok, true);
    assert.equal(restored.id, due.id);
    assert.equal(restored.zone, 'hot');
    const afterRestore = parseIndexTable(await readText(join(root, 'INDEX.md')));
    assert.ok(afterRestore.some(row => row.id === due.id && row.zone === 'hot'));
    // 用工具确认彻底清除回收站中剩余的条目。
    const again = await listTrash(root, { config });
    assert.equal(again.total, 1);
    const targetId = again.entries[0].id;
    const purged = await tools.memory_trash_purge.execute({ id: targetId, confirm: true });
    assert.equal(purged.ok, true);
    assert.equal(purged.remaining, 0);
    assert.equal((await listTrash(root, { config })).total, 0);
    const missing = await tools.memory_trash_restore.execute({ id: targetId });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'TRASH_NOT_FOUND');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('E1 自然到期先入回收站：INDEX/正文移除、完整可恢复、逐条 trash-in 审计（无正文）', async () => {
  const due = [mkEntry('faded', 2900), mkEntry('faded', 2800)];
  const others = Array.from({ length: 8 }, (_, i) => mkEntry('faded', 1000 + i));
  const entries = [...due, ...others];
  const root = await seed(entries);
  try {
    const config = resolveConfig({ protect_hours: 24 });
    const outcome = await runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'trash-e1', counts: {}, config });
    assert.equal(outcome.archive.transitionCounts.trashed, 2);
    assert.equal(outcome.archive.warning, null);
    // 活跃库移除
    const idx = parseIndexTable(await readText(join(root, 'INDEX.md')));
    assert.equal(idx.length, 8);
    assert.ok(!idx.some(e => e.id === due[0].id || e.id === due[1].id));
    const fadedText = await readText(join(root, 'faded.md'));
    assert.ok(!fadedText.includes(due[0].id) && !fadedText.includes(due[1].id));
    assert.equal(parseBodyDocument(fadedText).length, 8);
    // 回收站：诊断列表字段完整，摘要不含正文
    const listed = await listTrash(root, { now: NOW, config });
    assert.equal(listed.total, 2);
    assert.equal(listed.corrupt.length, 0);
    assert.equal(listed.trashDays, 30);
    const item = listed.entries.find(x => x.id === due[0].id);
    assert.ok(item);
    assert.equal(item.topic, due[0].topic);
    assert.equal(item.reason, 'natural');
    assert.equal(item.fromZone, 'faded');
    assert.equal(item.trashedAt, NOW);
    assert.equal(item.strength >= 0 && item.strength <= 1, true);
    assert.equal(item.pin, due[0].pin);
    assert.equal(item.rep, due[0].rep);
    assert.equal(item.summary, due[0].summary);
    assert.deepEqual(item.tags, due[0].tags);
    assert.equal(item.purgeAfter, new Date(Date.parse(NOW) + 30 * DAY).toISOString());
    assert.ok(!JSON.stringify(listed).includes('正文-'), '诊断列表只给摘要，不泄露正文');
    // 存储里有完整 INDEX 元数据 + 正文
    const stored = parseTrashStore(await readText(join(root, TRASH_STORE)));
    assert.equal(stored.entries.length, 2);
    const saved = stored.entries.find(x => x.id === due[0].id);
    assert.equal(saved.index.id, due[0].id);
    assert.equal(saved.index.zone, 'faded');
    assert.equal(saved.body.value, mkBody(due[0]).value);
    assert.equal(saved.body.reason, '原始理由');
    // 逐条审计，无正文
    const rec = await readText(join(root, 'reconcile.log'));
    for (const e of due) {
      assert.match(rec, new RegExp(`${NOW} trash-in id=${e.id} topic=${e.topic} reason=natural from=faded strength=\\d\\.\\d{3}`));
    }
    assert.ok(!rec.includes('正文-'), '审计不写正文');
    // 恢复需要的是活跃库视角：此时活跃 8 条，容量默认 1800，恢复可成功
    const restoredAt = '2026-12-21T16:00:00.000Z';
    const restored = await restoreTrashEntry(root, due[0].id, restoredAt, { config });
    assert.equal(restored.ok, true);
    assert.equal(restored.id, due[0].id);
    assert.equal(restored.topic, due[0].topic);
    assert.equal(restored.zone, 'hot');
    assert.equal(restored.file, 'facts.md');
    assert.equal(restored.rep, due[0].rep);
    assert.equal(restored.rows, 9);
    assert.equal(restored.remainingTrash, 1);
    const idx2 = parseIndexTable(await readText(join(root, 'INDEX.md')));
    const row = idx2.find(e => e.id === due[0].id);
    assert.ok(row);
    assert.equal(row.zone, 'hot');
    assert.equal(row.file, 'facts.md');
    assert.equal(row.lastReinforcedAt, restoredAt);
    assert.equal(row.fadeCandidateAt, null);
    assert.equal(row.fadedAt, null);
    assert.equal(row.topic, due[0].topic);
    assert.equal(row.summary, due[0].summary);
    assert.deepEqual(row.tags, due[0].tags);
    assert.equal(row.pin, due[0].pin);
    assert.equal(row.rep, due[0].rep);
    assert.equal(row.createdAt, due[0].createdAt);
    assert.equal(row.confidence, due[0].confidence);
    const facts2 = await readText(join(root, 'facts.md'));
    const bodyRow = parseBodyDocument(facts2).find(b => b.id === due[0].id);
    assert.ok(bodyRow, '正文恢复到 facts.md');
    assert.equal(bodyRow.value, mkBody(due[0]).value);
    assert.equal(bodyRow.reason, '原始理由');
    assert.deepEqual(bodyRow.tags, [...due[0].tags]);
    assert.equal(bodyRow.key, due[0].topic);
    assert.match(await readText(join(root, 'reconcile.log')), new RegExp(`${restoredAt} trash-restored id=${due[0].id} topic=${due[0].topic} from=trash to=hot`));
    assert.equal((await listTrash(root, { config })).total, 1, '恢复后删除该回收项');
    // 活跃 id 冲突：已恢复的 id 再次恢复必须拒绝，且不丢数据
    await assert.rejects(() => restoreTrashEntry(root, due[0].id, restoredAt, { config }), err => {
      assert.ok(err instanceof TrashError);
      assert.equal(err.code, 'TRASH_ACTIVE_ID_CONFLICT');
      assert.equal(err.id, due[0].id);
      return true;
    });
    assert.equal((await listTrash(root, { config })).total, 1);
    // 不存在的 id 明确 NOT_FOUND（不隐式批量）
    await assert.rejects(() => restoreTrashEntry(root, 'm-missing00001', NOW, { config }), err => isTrashError(err) && err.code === 'TRASH_NOT_FOUND');
    // 手动彻底清除另一条：只清指定 id、不要求满 30 天、逐条 trash-purged
    const otherId = due[1].id;
    const purged = await purgeTrashEntry(root, otherId, NOW, { config });
    assert.equal(purged.ok, true);
    assert.equal(purged.id, otherId);
    assert.equal(purged.topic, due[1].topic);
    assert.equal(purged.reason, 'natural');
    assert.equal(purged.remaining, 0);
    assert.equal((await listTrash(root, { config })).total, 0);
    const rec3 = await readText(join(root, 'reconcile.log'));
    assert.match(rec3, new RegExp(`${NOW} trash-purged id=${otherId} topic=${due[1].topic} cause=manual reason=natural from=trash`));
    // 活跃库/正文不受彻底清除影响
    assert.equal(parseIndexTable(await readText(join(root, 'INDEX.md'))).length, 9);
    // 事务残留清理、cursor 正常
    assert.deepEqual(await readdir(join(root, '.txn')).catch(() => []), []);
    assert.equal(await readCursorHour(root), '2026-12-21T15:00:00.000Z');
    // 手动清除不存在 id 明确失败
    await assert.rejects(() => purgeTrashEntry(root, otherId, NOW, { config }), err => isTrashError(err) && err.code === 'TRASH_NOT_FOUND');
    // 非法输入明确错误
    await assert.rejects(() => restoreTrashEntry(root, '../escape', NOW, { config }), err => isTrashError(err) && err.code === 'TRASH_INVALID_ID');
    await assert.rejects(() => purgeTrashEntry(root, due[0].id, 'not-a-time', { config }), err => isTrashError(err) && err.code === 'TRASH_INVALID_NOW');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('E2 活跃库已满拒绝恢复、活跃 id 冲突按 INDEX 判定、失败不改活跃库/回收站', async () => {
  const entries = [mkEntry('faded', 2900), mkEntry('faded', 2800)];
  const root = await seed(entries);
  try {
    const config = resolveConfig({ memory_max_entries: 2, protect_hours: 24 });
    const out = await runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'trash-e2', counts: {}, config });
    // 2 条冷区到期：trash 限额 max(1,floor(min(0.4,20)))=1 → 本轮只移 1 条，活跃剩 1 条
    assert.equal(out.archive.transitionCounts.trashed, 1);
    const trashedId = (await listTrash(root, { config })).entries[0].id;
    assert.equal(parseIndexTable(await readText(join(root, 'INDEX.md'))).length, 1);
    // 补一条新鲜活跃记忆 → 活跃 2/2 已满
    const fresh = mkEntry('hot', 1, { createdAt: isoAge(1), lastReinforcedAt: isoAge(1), file: 'facts.md', pin: false });
    const idxNow = parseIndexTable(await readText(join(root, 'INDEX.md')));
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable([...idxNow, fresh]), 'utf8');
    await writeFile(join(root, 'facts.md'), `${await readText(join(root, 'facts.md'))}${serializeBodyLine(mkBody(fresh))}\n`, 'utf8');
    const idxBefore = await readText(join(root, 'INDEX.md'));
    const trashBefore = await readText(join(root, TRASH_STORE));
    await assert.rejects(() => restoreTrashEntry(root, trashedId, NOW, { config }), err => {
      assert.ok(err instanceof TrashError);
      assert.equal(err.code, 'TRASH_FULL');
      assert.equal(err.detail.rows, 2);
      assert.equal(err.detail.capacity, 2);
      assert.match(err.message, /活跃库已满/);
      return true;
    });
    assert.equal(await readText(join(root, 'INDEX.md')), idxBefore, '满库拒绝不改 INDEX');
    assert.equal(await readText(join(root, TRASH_STORE)), trashBefore, '满库拒绝不删回收项');
    // 活跃 id 冲突：回收项 id 同时在 INDEX 中
    const activeDup = { ...entries[0], id: trashedId, zone: 'hot', file: 'facts.md', fadedAt: null, fadeCandidateAt: null };
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable([...idxNow, fresh, activeDup]), 'utf8');
    await assert.rejects(
      () => restoreTrashEntry(root, trashedId, NOW, { config: resolveConfig({ memory_max_entries: 10, protect_hours: 24 }) }),
      err => isTrashError(err) && err.code === 'TRASH_ACTIVE_ID_CONFLICT',
    );
    // 手动清除仍可精确清掉这一条，不碰活跃库
    await purgeTrashEntry(root, trashedId, NOW, { config: resolveConfig({ memory_max_entries: 10, protect_hours: 24 }) });
    assert.equal((await listTrash(root, { config: resolveConfig({ memory_max_entries: 10 }) })).total, 0);
    assert.ok((await readText(join(root, 'INDEX.md'))).includes(trashedId), '彻底清除只清回收项');
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ================================================================ E3. 保留期到期 + 损坏回收项

test('E3 回收站满 trash_days 才永久清除并逐条 trash-purged；29 天保留、31 天清且只清过期项', async () => {
  const entries = [mkEntry('faded', 2900), mkEntry('faded', 2800), ...Array.from({ length: 8 }, (_, i) => mkEntry('faded', 1000 + i))];
  const root = await seed(entries);
  try {
    const config = resolveConfig({ protect_hours: 24, trash_days: 30 });
    await runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'trash-e3', counts: {}, config });
    const list = await listTrash(root, { config });
    assert.equal(list.total, 2);
    const freshTrashAt = new Date(NOW_MS + 5 * DAY).toISOString();
    // 手工放入一条较新的回收项：验证到期逐条判断（旧的新建时间不影响它）
    const store = await readTrashStore(root);
    const newerEntry = makeTrashEntry({
      index: mkEntry('faded', 2500, { id: 'm-newertrash01' }),
      body: mkBody(mkEntry('faded', 2500, { id: 'm-newertrash01' })),
      trashedAt: freshTrashAt, reason: 'natural', strength: 0.1,
    });
    await writeFile(join(root, TRASH_STORE), serializeTrashStore({ version: 1, entries: [...store.store.entries, newerEntry] }), 'utf8');
    const before = await listTrash(root, { config });
    assert.equal(before.total, 3);
    const day29 = new Date(NOW_MS + 29 * DAY).toISOString();
    const r29 = await pruneRetention(root, config, day29);
    assert.equal(r29.trash, 0, '30 天内不自动清除');
    assert.equal((await listTrash(root, { config })).total, 3);
    // 恰好满 30 天的瞬间仍保留（与旧保留期口径一致），超过后才永久清除
    const exact30 = new Date(NOW_MS + 30 * DAY).toISOString();
    assert.equal((await pruneRetention(root, config, exact30)).trash, 0, '恰好 30 天仍保留');
    assert.equal((await listTrash(root, { config })).total, 3);
    // 31 天后：两条旧的自然到期条目过期；较新的那条仍在
    const day31 = new Date(NOW_MS + 31 * DAY).toISOString();
    const r31 = await pruneRetention(root, config, day31);
    assert.equal(r31.trash, 2);
    const left = await listTrash(root, { config });
    assert.equal(left.total, 1);
    assert.equal(left.entries[0].id, 'm-newertrash01');
    const rec = await readText(join(root, 'reconcile.log'));
    for (const item of store.store.entries) {
      assert.match(rec, new RegExp(`${day31} trash-purged id=${item.id} topic=${item.topic} cause=expired reason=${item.reason} from=trash`));
    }
    assert.ok(!rec.includes('m-newertrash01 topic=m-newertrash01'), '未到期条目不应被清除');
    // 活跃库不受影响
    assert.equal(parseIndexTable(await readText(join(root, 'INDEX.md'))).length, 8);
    // 旧版遗留/非受管 trash/ 子项仍按 mtime 超保留期清理，但受管存储 trash.json 绝不被误删
    await mkdir(join(root, 'trash', 'old-bin'), { recursive: true });
    await writeFile(join(root, 'trash', 'old-bin', 'x'), 'x', 'utf8');
    const oldDirTime = new Date(NOW_MS - 40 * DAY);
    await utimes(join(root, 'trash', 'old-bin'), oldDirTime, oldDirTime);
    const legacyPruned = await pruneRetention(root, config, day31);
    assert.equal(legacyPruned.trashLegacy, 1);
    assert.equal(legacyPruned.trash, 0, '未到期的受管回收项不受影响');
    assert.equal(existsSync(join(root, 'trash', 'old-bin')), false);
    assert.match(await readText(join(root, 'reconcile.log')), /trash-legacy-pruned name=old-bin ageDays=71/);
    assert.equal(existsSync(join(root, TRASH_STORE)), true, '受管存储不按文件 mtime 整份删除');
    // trash_days=0：全部到期立即清除
    const zero = resolveConfig({ trash_days: 0, protect_hours: 0 });
    const r0 = await pruneRetention(root, zero, day31);
    assert.equal(r0.trash, 1);
    assert.equal((await listTrash(root, { config })).total, 0);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('E4 损坏回收项明确失败且不丢数据：整文件坏 JSON / 单条坏记录 / 缺正文', async () => {
  const root = await seed([mkEntry('faded', 1000)]);
  try {
    const config = resolveConfig({});
    // 整文件不是合法 JSON
    await mkdir(join(root, 'trash'), { recursive: true });
    await writeFile(join(root, TRASH_STORE), '{broken json', 'utf8');
    await assert.rejects(() => listTrash(root, { config }), err => isTrashError(err) && err.code === 'TRASH_CORRUPT');
    await assert.rejects(() => restoreTrashEntry(root, 'm-1', NOW, { config }), err => isTrashError(err) && err.code === 'TRASH_CORRUPT');
    await assert.rejects(() => purgeTrashEntry(root, 'm-1', NOW, { config }), err => isTrashError(err) && err.code === 'TRASH_CORRUPT');
    assert.equal(await readText(join(root, TRASH_STORE)), '{broken json', '损坏的存储原样保留，不被覆盖');
    // 单条记录损坏：列表如实报告 corrupt，合法条目照常可列；严格恢复/清除仍拒绝
    const good = makeTrashEntry({ index: mkEntry('faded', 2500, { id: 'm-goodtrash01' }), body: mkBody(mkEntry('faded', 2500, { id: 'm-goodtrash01' })), trashedAt: NOW, reason: 'natural', strength: 0.2 });
    await writeFile(join(root, TRASH_STORE), `${JSON.stringify({ version: 1, entries: [good, { id: 'm-badbadbad01', topic: 'x' }] })}\n`, 'utf8');
    const listed = await listTrash(root, { config });
    assert.equal(listed.total, 1);
    assert.equal(listed.corrupt.length, 1);
    assert.equal(listed.corrupt[0].id, 'm-badbadbad01');
    assert.match(listed.corrupt[0].problem, /原因无效/);
    await assert.rejects(() => restoreTrashEntry(root, 'm-goodtrash01', NOW, { config }), err => isTrashError(err) && err.code === 'TRASH_CORRUPT');
    // 缺正文的条目：校验通过存储解析，但恢复明确失败、不修改活跃库/回收项
    const noBody = { ...good, id: 'm-nobody00001', topic: '无正文', body: null };
    noBody.index = { ...good.index, id: 'm-nobody00001', topic: '无正文' };
    await writeFile(join(root, TRASH_STORE), serializeTrashStore({ version: 1, entries: [noBody] }), 'utf8');
    const indexBefore = await readText(join(root, 'INDEX.md'));
    await assert.rejects(() => restoreTrashEntry(root, 'm-nobody00001', NOW, { config }), err => isTrashError(err) && err.code === 'TRASH_CORRUPT');
    assert.equal(await readText(join(root, 'INDEX.md')), indexBefore);
    assert.equal((await listTrash(root, { config })).total, 1, '失败不丢回收项');
    // 解析辅助：非法版本号直接抛 TRASH_CORRUPT；合法空存储可解析
    assert.throws(() => parseTrashStore('{"version":2,"entries":[]}'), err => isTrashError(err) && err.code === 'TRASH_CORRUPT');
    assert.equal(parseTrashStore('{"version":1,"entries":[]}').entries.length, 0);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ================================================================ E5. 备份 / 恢复 / 迁移一致处理

test('E5 备份含回收站、恢复回到备份时点；旧备份无回收站文件时恢复后一致清理；relocate 原样复制', async () => {
  const entries = [mkEntry('faded', 2900), mkEntry('faded', 2800), ...Array.from({ length: 8 }, (_, i) => mkEntry('faded', 1000 + i))];
  const root = await seed(entries);
  try {
    const config = resolveConfig({ protect_hours: 24 });
    await runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'trash-e5', counts: {}, config });
    const before = await listTrash(root, { config });
    assert.equal(before.total, 2);
    const backup = await createBackup(root, { now: NOW, runId: 'bk-e5', label: 'with-trash' }, config);
    assert.equal(Object.hasOwn(backup.manifest.files, TRASH_STORE), true, '回收站存储进入备份 manifest');
    assert.equal(await readText(join(backup.dir, TRASH_STORE)), await readText(join(root, TRASH_STORE)));
    const purgeId = before.entries[0].id;
    await purgeTrashEntry(root, purgeId, NOW, { config });
    assert.equal((await listTrash(root, { config })).total, 1);
    // 再新增一个回收项（自然到期另一批）后恢复备份：必须回到备份时点
    const restored = await restoreBackup(root, backup.dir, { now: NOW, runId: 'rs-e5', config });
    assert.ok(restored.restored.includes(TRASH_STORE));
    assert.equal(await readText(join(root, TRASH_STORE)), await readText(join(backup.dir, TRASH_STORE)));
    const after = await listTrash(root, { config });
    assert.equal(after.total, 2);
    assert.ok(after.entries.some(x => x.id === purgeId), '备份后清除的回收项随恢复找回');
    // 回滚快照包含恢复前的回收站存储
    const snapManifest = JSON.parse(await readText(join(restored.rollbackDir, 'manifest.json')));
    assert.equal(typeof snapManifest.files[TRASH_STORE], 'string');
    // 旧备份（无 trash/trash.json）：恢复后当前回收站被一致清理，不留孤儿
    await rm(join(backup.dir, TRASH_STORE));
    const manifestPath = join(backup.dir, 'manifest.json');
    const manifest = JSON.parse(await readText(manifestPath));
    delete manifest.files[TRASH_STORE];
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await restoreBackup(root, backup.dir, { now: NOW, runId: 'rs-e5-old', config });
    assert.equal(await readText(join(root, TRASH_STORE)), null, '旧备份时点没有回收站：恢复后不得残留当前回收站');
    assert.equal((await listTrash(root, { config })).total, 0);
    // 迁移：整库复制包含 trash/trash.json，哈希一致
    await writeFile(join(root, TRASH_STORE), serializeTrashStore({ version: 1, entries: [makeTrashEntry({ index: mkEntry('faded', 2500, { id: 'm-reloc000001' }), body: mkBody(mkEntry('faded', 2500, { id: 'm-reloc000001' })), trashedAt: NOW, reason: 'natural', strength: 0.3 })] }), 'utf8');
    const parent = await mkdtemp(join(tmpdir(), 'dsh-26-reloc-parent-'));
    try {
      const target = join(parent, 'moved-root');
      const relocConfig = resolveConfig({ allowed_relocate_roots: [parent] });
      const moved = await relocateMemory({ root, target, config: relocConfig, now: NOW });
      assert.equal(moved.ok, true, JSON.stringify(moved.problems));
      assert.equal(await readText(join(target, TRASH_STORE)), await readText(join(root, TRASH_STORE)));
      assert.equal(moved.rowsAfter, moved.rowsBefore);
    }
    finally {
      await rm(parent, { recursive: true, force: true });
    }
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ================================================================ E6. 回滚与崩溃恢复

test('E6 移入回收站与 INDEX/正文移除同一事务：写入失败回滚；崩溃只应用一半时恢复补全回收站副本', async () => {
  const entries = [mkEntry('faded', 2900), mkEntry('faded', 2800), ...Array.from({ length: 8 }, (_, i) => mkEntry('faded', 1000 + i))];
  const root = await seed(entries);
  let readOnly = false;
  try {
    const config = resolveConfig({ protect_hours: 24 });
    await mkdir(join(root, 'trash'), { recursive: true });
    await writeFile(join(root, TRASH_STORE), serializeTrashStore({ version: 1, entries: [] }), 'utf8');
    // 让事务在写到回收站存储时失败（Windows rename 覆盖只读文件 EPERM；POSIX 下 chmod 只读对同为 owner 的进程无效，
    // 因此只在 win32 上做真实 I/O 失败注入，其它平台跳过该注入）。
    if (process.platform === 'win32') {
      await chmod(join(root, TRASH_STORE), 0o444);
      readOnly = true;
      const indexBefore = await readText(join(root, 'INDEX.md'));
      const fadedBefore = await readText(join(root, 'faded.md'));
      const factsBefore = await readText(join(root, 'facts.md'));
      await assert.rejects(() => runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'rb-e6', counts: {}, config }), /EPERM|EACCES|EBUSY/);
      assert.equal(await readText(join(root, 'INDEX.md')), indexBefore, '失败回滚：INDEX 恢复原样');
      assert.equal(await readText(join(root, 'faded.md')), fadedBefore, '失败回滚：正文恢复原样');
      assert.equal(await readText(join(root, 'facts.md')), factsBefore);
      assert.equal(await readText(join(root, TRASH_STORE)), serializeTrashStore({ version: 1, entries: [] }), '失败回滚：回收站不变');
      assert.equal(await readCursorHour(root), null, 'cursor 不推进');
      // 既有事务语义：失败后保留未提交 journal + reconcile 证据供人工核对；清掉残留 journal 验证重试可成功。
      await rm(join(root, '.txn'), { recursive: true, force: true });
      await chmod(join(root, TRASH_STORE), 0o666);
      readOnly = false;
      const ok = await runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'rb-e6-retry', counts: {}, config });
      assert.equal(ok.archive.transitionCounts.trashed, 2);
      assert.equal((await listTrash(root, { config })).total, 2);
    }
  }
  finally {
    if (readOnly) await chmod(join(root, TRASH_STORE), 0o666).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }

  // 崩溃恢复：手工构造归档形状的事务（INDEX 移除 + 正文移除 + 回收站 + 审计），只应用 INDEX 后“崩溃”。
  const due = mkEntry('faded', 2900);
  const keep = Array.from({ length: 9 }, (_, i) => mkEntry('faded', 1000 + i));
  const crashRoot = await seed([due, ...keep]);
  try {
    const indexOld = await readText(join(crashRoot, 'INDEX.md'));
    const fadedOld = await readText(join(crashRoot, 'faded.md'));
    const indexAfter = serializeIndexTable(keep);
    const fadedAfter = `${parseBodyDocument(fadedOld).filter(b => b.id !== due.id).map(b => serializeBodyLine(b)).join('\n')}\n`;
    const trashEntry = makeTrashEntry({ index: due, body: mkBody(due), trashedAt: NOW, reason: 'natural', strength: 0.01 });
    const trashAfter = serializeTrashStore({ version: 1, entries: [trashEntry] });
    const reconcileAfter = `${NOW} trash-in id=${due.id} topic=${due.topic} reason=natural from=faded strength=0.010\n`;
    const ops = [
      { sequence: 1, phase: 'index', target: 'INDEX.md', beforeHash: hashContent(indexOld), afterHash: hashContent(indexAfter), payload: indexAfter },
      { sequence: 2, phase: 'body', target: 'faded.md', beforeHash: hashContent(fadedOld), afterHash: hashContent(fadedAfter), payload: fadedAfter },
      { sequence: 3, phase: 'report', target: TRASH_STORE, beforeHash: hashContent(null), afterHash: hashContent(trashAfter), payload: trashAfter },
      { sequence: 4, phase: 'report', target: 'reconcile.log', beforeHash: hashContent(null), afterHash: hashContent(reconcileAfter), payload: reconcileAfter },
    ];
    const tx = { runId: 'crash-sim', hour: '2026-12-21T15:00:00.000Z', archiveVersion: '1', operations: ops };
    await mkdir(join(crashRoot, 'trash'), { recursive: true });
    await prepareTransaction(crashRoot, tx, { advanceCursor: false });
    // 模拟崩溃发生在 INDEX 已写、正文/回收站/审计尚未写之间
    await writeFile(join(crashRoot, 'INDEX.md'), indexAfter, 'utf8');
    await recoverBeforeWrite(crashRoot);
    const idx = parseIndexTable(await readText(join(crashRoot, 'INDEX.md')));
    assert.ok(!idx.some(e => e.id === due.id));
    const faded = parseBodyDocument(await readText(join(crashRoot, 'faded.md')));
    assert.ok(!faded.some(b => b.id === due.id), '恢复后正文移除完成');
    const store = parseTrashStore(await readText(join(crashRoot, TRASH_STORE)));
    assert.equal(store.entries.length, 1, '恢复后回收站副本补全，不会 INDEX 已删却无副本');
    assert.equal(store.entries[0].id, due.id);
    assert.equal(store.entries[0].body.value, mkBody(due).value);
    assert.match(await readText(join(crashRoot, 'reconcile.log')), /trash-in id=/);
    assert.equal(await readCursorHour(crashRoot), null, '非归档事务不得推进 cursor');
    assert.deepEqual(await readdir(join(crashRoot, '.txn')).catch(() => []), []);
    // 事务提交后再恢复一次（幂等）：不产生重复回收项/重复审计
    await recoverBeforeWrite(crashRoot);
    assert.equal(parseTrashStore(await readText(join(crashRoot, TRASH_STORE))).entries.length, 1);
    assert.equal((await readText(join(crashRoot, 'reconcile.log')).then(t => t.match(/trash-in/g)?.length ?? 0)), 1);
  }
  finally {
    await rm(crashRoot, { recursive: true, force: true });
  }
});

// ================================================================ E7. 链接越界防护

test('E7 回收站目录被换成指向根外的链接：读取/恢复/归档拒绝且不在根外写入', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-26-trash-link-'));
  const outside = await mkdtemp(join(tmpdir(), 'dsh-26-trash-out-'));
  try {
    const entries = [mkEntry('faded', 2900)];
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries), 'utf8');
    await writeFile(join(root, 'facts.md'), '', 'utf8');
    await writeFile(join(root, 'faded.md'), `${serializeBodyLine(mkBody(entries[0]))}\n`, 'utf8');
    let linked = false;
    try {
      await symlink(outside, join(root, 'trash'), process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    }
    catch {
      linked = false;
    }
    if (!linked) {
      t.skip('当前环境不允许创建目录链接，跳过回收站越界用例');
      return;
    }
    const config = resolveConfig({ protect_hours: 0 });
    // listTrash / restore 拒绝（恢复用活跃库中不存在的 id，确保先走到回收站路径而不是 id 冲突）
    await assert.rejects(() => listTrash(root, { config }), /越出记忆根目录/);
    await assert.rejects(() => restoreTrashEntry(root, 'm-nonexistent01', NOW, { config }), /越出记忆根目录/);
    await assert.rejects(() => purgeTrashEntry(root, 'm-nonexistent01', NOW, { config }), /越出记忆根目录/);
    // 归档尝试移入回收站也必须拒绝，且不在根外创建 trash.json
    await assert.rejects(() => runHourlyArchive(root, { now: NOW, clockStable: true, runId: 'link-e7', counts: {}, config }), /越出记忆根目录/);
    assert.equal(existsSync(join(outside, 'trash.json')), false, '不得顺着链接写出根外');
    assert.deepEqual(await readdir(outside), []);
    // INDEX 未被移走（事务前就失败）
    assert.ok((await readText(join(root, 'INDEX.md'))).includes(entries[0].id));
  }
  finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

// ================================================================ G. 手工回收：先强制整合、再腾空；结构化忙

test('G1 手工回收：单次最多 ceil(容量×5%)，移除进回收站；不足目标可多次操作；锁忙结构化冲突带进度', async () => {
  const entries = [
    mkEntry('faded', 2900, { topic: '甲' }), mkEntry('faded', 2800, { topic: '乙' }),
    mkEntry('faded', 2700, { topic: '丙' }), mkEntry('faded', 2600, { topic: '丁' }),
    mkEntry('faded', 2500, { topic: '戊' }), mkEntry('faded', 2400, { topic: '己' }),
  ];
  const root = await seed(entries);
  try {
    const config = resolveConfig({
      memory_max_entries: 5, protect_hours: 0,
      fade_at_hours: 99_999, fade_cand_hours: 99_999, delete_at_hours: 100_000,
    });
    // 容量 5：默认单次上限 max(1, ceil(0.25))=1 条；目标行数 floor(5×0.9)=4，需要 2 条 → 一次只推进 1 条
    const lockDir = join(root, '.lock');
    const held = await acquireLock(lockDir, { runId: 'holder-g1', pid: process.pid, acquiredAt: NOW, heartbeatAt: NOW }, NOW, 90);
    assert.equal(held.ok, true);
    let busy;
    try {
      await reclaimSpace(root, { config, now: NOW });
    }
    catch (error) {
      busy = error;
    }
    assert.ok(busy instanceof ReclaimConflictError, '锁忙必须是结构化冲突而不是裸 Error');
    assert.equal(isReclaimConflictError(busy), true);
    assert.equal(busy.code, 'reclaim-busy');
    assert.equal(busy.busy, true);
    assert.equal(busy.progress.committed, false);
    assert.equal(busy.progress.merged, 0);
    assert.equal(busy.progress.removed, 0);
    assert.equal(busy.progress.rows, 6);
    assert.equal(busy.progress.capacity, 5);
    // 锁忙时没有半完成：INDEX 原样
    assert.equal(parseIndexTable(await readText(join(root, 'INDEX.md'))).length, 6);
    await releaseLock(lockDir, 'holder-g1');
    const first = await reclaimSpace(root, { config, now: NOW });
    assert.equal(first.merged, 0);
    assert.equal(first.removed, 1);
    assert.equal(first.trashed, 1);
    assert.equal(first.rows, 5);
    assert.equal(first.capacity, 5);
    // 仍高于目标 4：再点一次继续推进（不是一次到 10%）
    const second = await reclaimSpace(root, { config, now: '2026-12-21T16:00:00.000Z' });
    assert.equal(second.removed, 1);
    assert.equal(second.rows, 4);
    const third = await reclaimSpace(root, { config, now: '2026-12-21T17:00:00.000Z' });
    assert.equal(third.removed, 0);
    assert.equal(third.rows, 4);
    assert.equal(third.skipped, 'enough-space');
    // 两条移除都在回收站（reason=reclaim），reconcile 逐条 trash-in 且不含正文
    const trash = await listTrash(root, { config });
    assert.equal(trash.total, 2);
    assert.ok(trash.entries.every(item => item.reason === 'reclaim' && item.fromZone === 'faded'));
    const rec = await readText(join(root, 'reconcile.log'));
    const lines = rec.split('\n').filter(line => line.includes('trash-in'));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, / trash-in id=m-.* topic=[甲乙丙丁戊己] reason=reclaim from=faded strength=\d\.\d{3}$/);
    assert.ok(!rec.includes('正文-'), '审计不写正文');
    // 回收站里的第一条可以恢复
    const restored = await restoreTrashEntry(root, trash.entries[0].id, NOW, { config });
    assert.equal(restored.rows, 5);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('G2 手工回收先强制整合：合并进回收站（merged>0/removed=0 时 skipped=enough-space 明示合并已发生）', async () => {
  const a = mkEntry('hot', 10, { topic: '记忆插件配置', summary: '记忆插件的配置项保存在本地', createdAt: isoAge(1), lastReinforcedAt: isoAge(1), fadedAt: null, file: 'facts.md' });
  const b = mkEntry('hot', 10, { topic: '记忆插件配置项', summary: '记忆插件的配置项保存在本地文件', createdAt: isoAge(1), lastReinforcedAt: isoAge(1), fadedAt: null, file: 'facts.md' });
  const root = await seed([a, b]);
  try {
    const config = resolveConfig({ memory_max_entries: 100, protect_hours: 24 });
    const result = await reclaimSpace(root, { config, now: NOW });
    assert.equal(result.merged, 1);
    assert.equal(result.removed, 0);
    assert.equal(result.trashed, 1);
    assert.equal(result.rows, 1);
    assert.equal(result.skipped, 'enough-space');
    const idx = parseIndexTable(await readText(join(root, 'INDEX.md')));
    assert.equal(idx.length, 1);
    const trash = await listTrash(root, { config });
    assert.equal(trash.total, 1);
    assert.equal(trash.entries[0].reason, 'consolidated');
    assert.equal(trash.entries[0].fromZone, 'hot');
    assert.match(await readText(join(root, 'consolidate.log')), /merge m-/);
    const rec = await readText(join(root, 'reconcile.log'));
    assert.match(rec, /trash-in id=m-.* reason=consolidated from=hot strength=/);
    assert.match(rec, /trash-in/);
    assert.ok(!rec.includes('记忆插件的配置项保存在本地'), '审计不含正文');
    // 被合并条目完整可恢复
    const mergedId = trash.entries[0].id;
    const restored = await restoreTrashEntry(root, mergedId, NOW, { config });
    assert.equal(restored.rows, 2);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('G3 独立 consolidateOnce 的被合并条目也进回收站并逐条审计；保留置顶与 consolidate.log 哈希留痕', async () => {
  const a = mkEntry('hot', 10, { topic: '记忆插件配置', summary: '记忆插件的配置项保存在本地', createdAt: isoAge(1), lastReinforcedAt: isoAge(1), fadedAt: null, file: 'facts.md' });
  const b = mkEntry('hot', 10, { topic: '记忆插件配置项', summary: '记忆插件的配置项保存在本地文件', createdAt: isoAge(1), lastReinforcedAt: isoAge(1), fadedAt: null, file: 'facts.md' });
  const c = mkEntry('hot', 10, { topic: '星图渲染', summary: '星图用 canvas 逐帧渲染星点', createdAt: isoAge(1), lastReinforcedAt: isoAge(1), fadedAt: null, file: 'facts.md' });
  const root = await seed([a, b, c]);
  try {
    const config = resolveConfig({ allow_unsafe_root: true });
    const result = await consolidateOnce(root, { now: new Date(NOW), threshold: 0.6, config });
    assert.equal(result.ran, true);
    assert.equal(result.merged, 1);
    assert.equal(result.trashed, 1);
    const goneId = result.merges[0].removed[0];
    const trash = await listTrash(root, { config });
    assert.equal(trash.total, 1);
    assert.equal(trash.entries[0].id, goneId);
    assert.equal(trash.entries[0].reason, 'consolidated');
    const stored = parseTrashStore(await readText(join(root, TRASH_STORE))).entries[0];
    assert.ok(stored.index && stored.body && stored.body.value.length > 0 && stored.body.reason !== undefined);
    const log = await readText(join(root, 'consolidate.log'));
    assert.match(log, /sha=[0-9a-f]{16}/, '原 consolidate.log 留痕格式保持');
    const rec = await readText(join(root, 'reconcile.log'));
    assert.match(rec, new RegExp(`trash-in id=${goneId} .*reason=consolidated from=hot strength=`));
    // 恢复被合并者
    const restored = await restoreTrashEntry(root, goneId, NOW, { config });
    assert.equal(restored.rows, 3);
    assert.equal(parseTrashStore(await readText(join(root, TRASH_STORE))).entries.length, 0);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
});
