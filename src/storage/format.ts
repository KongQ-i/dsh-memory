/**
 * 磁盘格式编解码（v6 §5）。纯字符串 ↔ 对象，不触碰文件系统。
 *
 * 设计约束：
 * - 解析是运行时校验，不是类型断言。字段缺失、枚举越界、时间非法、id 重复都抛错。
 * - 错误消息只带文件名、行号、字段名，不回显内容（对齐 v6 §7.1 的拒绝日志规则）。
 * - 只生成可被本模块解析回来的输出；两侧共用同一组校验，避免序列化静默产生坏行。
 * - 保留序列（正文的 ` ——` 与 `；<字段>:`、pending 的 ` | `）由写入侧拒绝，
 *   不擅自发明转义方案。格式本身的弱点是已知缺口，需产品决策。
 */
import type {
  BodyLine, Confidence, Hit, IndexEntry, MatchKind, PendingEntry, PendingStatus,
} from '../contracts.ts';
import { epochMillis } from '../core/time.ts';
import { isValidEventDate, validatePathSegment, validateRelativePath } from '../core/validation.ts';

const ZONES = ['hot', 'faded'];
const CONFIDENCES = ['高', '中', '低'];
const MATCHES = ['exact', 'prefix', 'assoc', 'summary'];
/** §5.1 的 13 列，顺序即表头顺序。 */
const INDEX_COLUMNS = [
  'id', '文件', '区', 'tags', 'last_reinforced_at', 'rep', 'conf', 'pin',
  'fade_cand', 'faded_at', 'created_at', '主题', '摘要',
];
/** §5.2 中分隔正文与理由/来源的空格 + 两个破折号。 */
const REASON_SEPARATOR = ' ——';
/** §5.4 的列分隔符（空格管道空格），不是单个竖线。 */
const PENDING_SEPARATOR = ' | ';
/** 正文里会被误认为字段边界的序列，写入侧必须拒绝。 */
const BODY_FIELD_SEPARATOR = /；\s*(?:tags|event_at|observed_at|updated_at):/;
const RUN_ID = /^[A-Za-z0-9.:+#_~-]{1,128}$/;
const SCORE_TEXT = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const LINE_BREAK = /[\r\n\u2028\u2029]/;

function fail(kind: string, where: string, detail: string): never {
  throw new TypeError(`${kind}格式无效（${where}）：${detail}`);
}

function assertNoBreaks(kind: string, where: string, field: string, value: string): void {
  if (LINE_BREAK.test(value))
    fail(kind, where, `${field} 不得包含换行`);
}

function assertTrimmed(kind: string, where: string, field: string, value: string): void {
  assertNoBreaks(kind, where, field, value);
  if (value !== value.trim())
    fail(kind, where, `${field} 首尾不得有空白`);
}

function expectSegment(kind: string, where: string, field: string, value: string): void {
  assertNoBreaks(kind, where, field, value);
  try {
    validatePathSegment(value);
  }
  catch {
    fail(kind, where, `${field} 不是合法路径片段`);
  }
}

function expectRelativePath(kind: string, where: string, field: string, value: string): void {
  assertNoBreaks(kind, where, field, value);
  try {
    validateRelativePath(value);
  }
  catch {
    fail(kind, where, `${field} 不是合法相对路径`);
  }
}

function expectInstant(kind: string, where: string, field: string, value: string): void {
  try {
    epochMillis(value);
  }
  catch {
    fail(kind, where, `${field} 不是 UTC RFC 3339 时间`);
  }
}

function assertTags(kind: string, where: string, tags: readonly string[]): void {
  const seen = new Set<string>();
  tags.forEach(tag => {
    if (tag === '')
      fail(kind, where, 'tags 含空项');
    assertTrimmed(kind, where, 'tags', tag);
    if (tag.includes(','))
      fail(kind, where, 'tags 含逗号');
    if (seen.has(tag))
      fail(kind, where, 'tags 重复');
    seen.add(tag);
  });
}

function assertRunId(kind: string, where: string, value: string): void {
  if (!RUN_ID.test(value))
    fail(kind, where, 'run_id 含非法字符或超长');
}

function lastMatch(source: string, pattern: RegExp): { index: number; length: number } | null {
  let found: { index: number; length: number } | null = null;
  for (const match of source.matchAll(pattern)) {
    found = { index: match.index ?? 0, length: match[0]!.length };
  }
  return found;
}

function cutSuffix(
  kind: string,
  where: string,
  source: string,
  pattern: RegExp,
  field: string,
): { head: string; value: string } {
  const found = lastMatch(source, pattern);
  if (found === null)
    fail(kind, where, `缺少 ${field}`);
  return {
    head: source.slice(0, found.index),
    value: source.slice(found.index + found.length).trim(),
  };
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}

// ---------------------------------------------------------------- INDEX (§5.1)

function assertIndexEntry(entry: IndexEntry, where: string): void {
  expectSegment('INDEX', where, 'id', entry.id);
  expectRelativePath('INDEX', where, '文件', entry.file);
  if (!ZONES.includes(entry.zone))
    fail('INDEX', where, '区取值无效');
  assertTags('INDEX', where, entry.tags);
  expectInstant('INDEX', where, 'last_reinforced_at', entry.lastReinforcedAt);
  if (!Number.isSafeInteger(entry.rep) || entry.rep < 0)
    fail('INDEX', where, 'rep 必须为非负安全整数');
  if (!CONFIDENCES.includes(entry.confidence))
    fail('INDEX', where, 'conf 取值无效');
  if (entry.fadeCandidateAt !== null)
    expectInstant('INDEX', where, 'fade_cand', entry.fadeCandidateAt);
  if (entry.fadedAt !== null)
    expectInstant('INDEX', where, 'faded_at', entry.fadedAt);
  // 状态机断链：冷区必须带 faded_at，热区不得残留 faded_at。
  if ((entry.zone === 'faded') !== (entry.fadedAt !== null))
    fail('INDEX', where, '区与 faded_at 不一致');
  expectInstant('INDEX', where, 'created_at', entry.createdAt);
  assertTrimmed('INDEX', where, '主题', entry.topic);
  assertTrimmed('INDEX', where, '摘要', entry.summary);
}

function escapeIndexCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function splitIndexRow(line: string, where: string): string[] {
  if (!line.startsWith('|'))
    fail('INDEX', where, '行必须以 | 开头');
  const cells: string[] = [];
  let buffer = '';
  for (let index = 1; index < line.length; index += 1) {
    const char = line.charAt(index);
    if (char === '\\') {
      const next = line.charAt(index + 1);
      if (next !== '\\' && next !== '|')
        fail('INDEX', where, '单元格存在非法转义');
      buffer += next;
      index += 1;
      continue;
    }
    if (char === '|') {
      cells.push(buffer.trim());
      buffer = '';
      continue;
    }
    buffer += char;
  }
  if (buffer.trim() !== '')
    fail('INDEX', where, '行未以 | 结束');
  return cells;
}

export function serializeIndexTable(entries: readonly IndexEntry[]): string {
  const seen = new Set<string>();
  const lines = [
    `| ${INDEX_COLUMNS.join(' | ')} |`,
    `| ${INDEX_COLUMNS.map(() => '---').join(' | ')} |`,
  ];
  entries.forEach((entry, position) => {
    const where = `序列化第 ${position + 1} 条`;
    assertIndexEntry(entry, where);
    if (seen.has(entry.id))
      fail('INDEX', where, 'id 重复');
    seen.add(entry.id);
    const cells = [
      entry.id,
      entry.file,
      entry.zone,
      entry.tags.join(','),
      entry.lastReinforcedAt,
      String(entry.rep),
      entry.confidence,
      entry.pin ? '1' : '0',
      entry.fadeCandidateAt ?? '',
      entry.fadedAt ?? '',
      entry.createdAt,
      entry.topic,
      entry.summary,
    ];
    lines.push(`| ${cells.map(escapeIndexCell).join(' | ')} |`);
  });
  return `${lines.join('\n')}\n`;
}

export function parseIndexTable(text: string): readonly IndexEntry[] {
  const entries: IndexEntry[] = [];
  const seen = new Map<string, number>();
  let headerLine = -1;
  text.split('\n').forEach((raw, position) => {
    const line = raw.replace(/\r$/, '').trim();
    if (line === '' || line.startsWith('#'))
      return;
    const where = `第 ${position + 1} 行`;
    const cells = splitIndexRow(line, where);
    if (headerLine < 0) {
      if (cells.length !== INDEX_COLUMNS.length
        || cells.some((cell, index) => cell !== INDEX_COLUMNS[index])) {
        fail('INDEX', where, '表头与 13 列契约不符');
      }
      headerLine = position + 1;
      return;
    }
    if (isSeparatorRow(cells))
      return;
    if (cells.length !== INDEX_COLUMNS.length) {
      fail('INDEX', where, `列数为 ${cells.length}，预期 ${INDEX_COLUMNS.length}`);
    }
    const at = (index: number): string => cells[index] ?? '';
    const zone = at(2);
    const confidence = at(6);
    const pin = at(7);
    const repText = at(5);
    if (zone !== 'hot' && zone !== 'faded')
      fail('INDEX', where, '区取值无效');
    if (!CONFIDENCES.includes(confidence))
      fail('INDEX', where, 'conf 取值无效');
    if (pin !== '0' && pin !== '1')
      fail('INDEX', where, 'pin 只能为 0 或 1');
    if (!/^\d+$/.test(repText))
      fail('INDEX', where, 'rep 必须为十进制非负整数');
    const rep = Number(repText);
    if (!Number.isSafeInteger(rep))
      fail('INDEX', where, 'rep 超出安全整数范围');
    const entry: IndexEntry = {
      id: at(0),
      file: at(1),
      zone,
      tags: at(3) === '' ? [] : at(3).split(',').map(tag => tag.trim()),
      lastReinforcedAt: at(4),
      rep,
      confidence: confidence as Confidence,
      pin: pin === '1',
      fadeCandidateAt: at(8) === '' ? null : at(8),
      fadedAt: at(9) === '' ? null : at(9),
      createdAt: at(10),
      topic: at(11),
      summary: at(12),
    };
    assertIndexEntry(entry, where);
    const previous = seen.get(entry.id);
    if (previous !== undefined)
      fail('INDEX', where, `id 与第 ${previous} 行重复`);
    seen.set(entry.id, position + 1);
    entries.push(entry);
  });
  if (headerLine < 0)
    fail('INDEX', '全文', '缺少表头');
  return entries;
}

// ---------------------------------------------------------------- 正文 (§5.2)

function assertFreeText(
  kind: string,
  where: string,
  field: string,
  value: string,
  options: { allowEmpty: boolean },
): void {
  if (!options.allowEmpty && value === '')
    fail(kind, where, `${field} 不得为空`);
  assertTrimmed(kind, where, field, value);
}

function assertBodyFreeText(
  where: string,
  field: string,
  value: string,
  options: { allowEmpty: boolean },
): void {
  assertFreeText('正文', where, field, value, options);
  if (value.includes(REASON_SEPARATOR))
    fail('正文', where, `${field} 含保留序列 ——`);
  if (BODY_FIELD_SEPARATOR.test(value))
    fail('正文', where, `${field} 含保留字段分隔序列`);
}

function assertBodyLine(entry: BodyLine, where: string): void {
  expectSegment('正文', where, 'id', entry.id);
  assertBodyFreeText(where, '属性', entry.key, { allowEmpty: false });
  if (entry.key.includes(']'))
    fail('正文', where, '属性不得包含右方括号');
  assertBodyFreeText(where, '内容', entry.value, { allowEmpty: false });
  assertBodyFreeText(where, '理由', entry.reason, { allowEmpty: true });
  assertTags('正文', where, entry.tags);
  entry.tags.forEach(tag => {
    if (BODY_FIELD_SEPARATOR.test(tag))
      fail('正文', where, 'tags 含保留字段分隔序列');
  });
  if (!isValidEventDate(entry.eventAt))
    fail('正文', where, 'event_at 精度或日期无效');
  expectInstant('正文', where, 'observed_at', entry.observedAt);
  expectInstant('正文', where, 'updated_at', entry.updatedAt);
}

export function serializeBodyLine(entry: BodyLine): string {
  const where = '序列化正文';
  assertBodyLine(entry, where);
  const tags = entry.tags.length > 0 ? `；tags: ${entry.tags.join(',')}` : '';
  const event = entry.eventAt === null ? '；event_at: ' : `；event_at: ${entry.eventAt}`;
  return `- [${entry.id}] [${entry.key}] ${entry.value}${REASON_SEPARATOR} ${entry.reason}`
    + `${tags}${event}；observed_at: ${entry.observedAt}；updated_at: ${entry.updatedAt}`;
}

export function parseBodyLine(line: string, where = '正文行'): BodyLine {
  const text = line.replace(/\r$/, '').trim();
  if (!text.startsWith('- ['))
    fail('正文', where, '条目必须以 - [id] 开头');
  const updated = cutSuffix('正文', where, text, /；updated_at:\s?/g, 'updated_at');
  const observed = cutSuffix('正文', where, updated.head, /；observed_at:\s?/g, 'observed_at');
  const event = cutSuffix('正文', where, observed.head, /；event_at:\s?/g, 'event_at');
  const tagsAt = lastMatch(event.head, /；tags:\s?/g);
  const body = tagsAt === null ? event.head : event.head.slice(0, tagsAt.index);
  const tagsText = tagsAt === null ? '' : event.head.slice(tagsAt.index + tagsAt.length);
  const closeId = body.indexOf(']');
  if (closeId < 0)
    fail('正文', where, '缺少 id 结束符');
  const id = body.slice('- ['.length, closeId);
  const afterId = body.slice(closeId + 1);
  if (!afterId.startsWith(' ['))
    fail('正文', where, '缺少属性起始符');
  const closeKey = afterId.indexOf(']', 2);
  if (closeKey < 0)
    fail('正文', where, '缺少属性结束符');
  const key = afterId.slice(2, closeKey);
  const remainder = afterId.slice(closeKey + 1);
  if (!remainder.startsWith(' '))
    fail('正文', where, '属性后缺少空格');
  const payload = remainder.slice(1);
  const separator = payload.lastIndexOf(REASON_SEPARATOR);
  if (separator < 0)
    fail('正文', where, '缺少理由分隔符 ——');
  const entry: BodyLine = {
    id,
    key,
    value: payload.slice(0, separator).trim(),
    reason: payload.slice(separator + REASON_SEPARATOR.length).trim(),
    tags: tagsText === '' ? [] : tagsText.split(',').map(tag => tag.trim()),
    eventAt: event.value === '' ? null : event.value,
    observedAt: observed.value,
    updatedAt: updated.value,
  };
  assertBodyLine(entry, where);
  return entry;
}

export function parseBodyDocument(text: string): readonly BodyLine[] {
  const entries: BodyLine[] = [];
  text.split('\n').forEach((raw, position) => {
    const line = raw.replace(/\r$/, '').trim();
    if (line === '' || line.startsWith('#'))
      return;
    const where = `第 ${position + 1} 行`;
    if (!line.startsWith('- ['))
      fail('正文', where, '无法识别的行，条目必须以 - [id] 开头');
    entries.push(parseBodyLine(line, where));
  });
  return entries;
}

// ---------------------------------------------------------------- hits (§5.3)

function assertHit(hit: Hit, where: string): void {
  expectSegment('命中', where, 'session', hit.session);
  expectSegment('命中', where, 'id', hit.id);
  expectInstant('命中', where, 'injected_at', hit.injectedAt);
  if (!MATCHES.includes(hit.match))
    fail('命中', where, 'match 取值无效');
  if (!Number.isFinite(hit.score) || hit.score < 0)
    fail('命中', where, 'score 必须为有限非负数');
  if (hit.clue !== 'strong' && hit.clue !== 'normal')
    fail('命中', where, 'clue 取值无效');
  if (hit.stage !== 'injected' && hit.stage !== 'confirmed')
    fail('命中', where, 'stage 取值无效');
}

export function serializeHitLine(hit: Hit): string {
  assertHit(hit, '序列化命中');
  return `${hit.id},${hit.injectedAt},match=${hit.match},score=${String(hit.score)},`
    + `clue=${hit.clue},stage=${hit.stage}`;
}

export function parseHitLine(line: string, session: string, where = '命中行'): Hit {
  const cells = line.replace(/\r$/, '').trim().split(',');
  if (cells.length !== 6)
    fail('命中', where, `字段数为 ${cells.length}，预期 6`);
  const at = (index: number): string => cells[index] ?? '';
  const matchText = at(2);
  const scoreText = at(3);
  const clueText = at(4);
  const stageText = at(5);
  if (!matchText.startsWith('match='))
    fail('命中', where, '缺少 match 字段');
  if (!scoreText.startsWith('score='))
    fail('命中', where, '缺少 score 字段');
  if (!clueText.startsWith('clue='))
    fail('命中', where, '缺少 clue 字段');
  if (!stageText.startsWith('stage='))
    fail('命中', where, '缺少 stage 字段');
  const score = scoreText.slice('score='.length);
  if (!SCORE_TEXT.test(score))
    fail('命中', where, 'score 不是十进制数值');
  const hit: Hit = {
    session,
    id: at(0),
    injectedAt: at(1),
    match: matchText.slice('match='.length) as MatchKind,
    score: Number(score),
    clue: clueText.slice('clue='.length) as Hit['clue'],
    stage: stageText.slice('stage='.length) as Hit['stage'],
  };
  assertHit(hit, where);
  return hit;
}

export function parseHitLog(text: string, session: string): readonly Hit[] {
  const hits: Hit[] = [];
  text.split('\n').forEach((raw, position) => {
    const line = raw.replace(/\r$/, '').trim();
    if (line === '')
      return;
    hits.push(parseHitLine(line, session, `第 ${position + 1} 行`));
  });
  return hits;
}

// ---------------------------------------------------------------- pending (§5.4)

function statusText(status: PendingStatus): string {
  return status.kind === 'processing' ? `processing:${status.runId}` : status.kind;
}

function parseStatus(text: string, where: string): PendingStatus {
  if (text === 'queued' || text === 'consumed' || text === 'stale')
    return { kind: text };
  if (text.startsWith('processing:')) {
    const runId = text.slice('processing:'.length);
    assertRunId('队列', where, runId);
    return { kind: 'processing', runId };
  }
  return fail('队列', where, '状态取值无效');
}

function assertPending(entry: PendingEntry, where: string): void {
  if (entry.status.kind === 'processing')
    assertRunId('队列', where, entry.status.runId);
  expectInstant('队列', where, 'queued_at', entry.queuedAt);
  const { candidate } = entry;
  assertFreeText('队列', where, '属性', candidate.key, { allowEmpty: false });
  assertFreeText('队列', where, '内容', candidate.value, { allowEmpty: false });
  assertFreeText('队列', where, '理由', candidate.reason, { allowEmpty: true });
  if (candidate.tags.length < 3 || candidate.tags.length > 6)
    fail('队列', where, 'tags 数量必须为 3 到 6');
  assertTags('队列', where, candidate.tags);
  if (!CONFIDENCES.includes(candidate.confidence))
    fail('队列', where, '置信度取值无效');
  if (!isValidEventDate(candidate.event_at))
    fail('队列', where, 'event_at 精度或日期无效');
  expectSegment('队列', where, '来源会话', entry.session);
  assertRunId('队列', where, entry.runId);
  // 自由文本不得含列分隔符，否则行无法被确定性切分。
  for (const [field, value] of [
    ['属性', candidate.key], ['内容', candidate.value], ['理由', candidate.reason],
  ]) {
    if (value!.includes(PENDING_SEPARATOR))
      fail('队列', where, `${field} 含保留分隔符 |`);
  }
}

export function serializePendingLine(entry: PendingEntry): string {
  assertPending(entry, '序列化队列');
  return [
    statusText(entry.status),
    entry.queuedAt,
    entry.candidate.key,
    entry.candidate.value,
    entry.candidate.reason,
    entry.candidate.tags.join(','),
    entry.candidate.confidence,
    entry.candidate.pin ? '1' : '0',
    entry.candidate.event_at ?? '',
    entry.session,
    entry.runId,
  ].join(PENDING_SEPARATOR);
}

export function parsePendingLine(line: string, where = '队列行'): PendingEntry {
  const parts = line.replace(/\r$/, '').trim().split(PENDING_SEPARATOR);
  if (parts.length !== 11) {
    fail('队列', where, `字段数为 ${parts.length}，预期 11；自由文本可能含保留分隔符 |`);
  }
  const at = (index: number): string => parts[index] ?? '';
  const confidence = at(6);
  const pin = at(7);
  if (!CONFIDENCES.includes(confidence))
    fail('队列', where, '置信度取值无效');
  if (pin !== '0' && pin !== '1')
    fail('队列', where, 'pin 只能为 0 或 1');
  const tags = at(5) === '' ? [] : at(5).split(',').map(tag => tag.trim());
  const entry: PendingEntry = {
    candidate: {
      key: at(2),
      value: at(3),
      reason: at(4),
      tags,
      confidence: confidence as Confidence,
      pin: pin === '1',
      event_at: at(8) === '' ? null : at(8),
    },
    status: parseStatus(at(0), where),
    queuedAt: at(1),
    session: at(9),
    runId: at(10),
  };
  assertPending(entry, where);
  return entry;
}

export function parsePendingDocument(text: string): readonly PendingEntry[] {
  const entries: PendingEntry[] = [];
  text.split('\n').forEach((raw, position) => {
    const line = raw.replace(/\r$/, '').trim();
    if (line === '' || line.startsWith('#'))
      return;
    entries.push(parsePendingLine(line, `第 ${position + 1} 行`));
  });
  return entries;
}
