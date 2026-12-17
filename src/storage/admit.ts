/**
 * 候选准入（v6 §6.4 第 6 步）：把配额内的候选变成正文行与 INDEX 行。
 *
 * 只产出事务计划，不直接写盘——提交由调用方用 `storage/transaction.ts` 完成，
 * 这样配额、pending 回写、报告计数与正文/索引属于同一个事务。
 *
 * 更新时旧值会写进 `reconcile.log` 留痕；若旧值命中敏感扫描，只记哈希，不留原文。
 */
import { randomUUID } from 'node:crypto';
import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { BodyLine, Candidate, IndexEntry, PendingEntry, UtcInstant } from '../contracts.ts';
import type { ArchiveCounts } from '../core/archive.ts';
import { applyQuota, classifyCandidates } from '../core/classify.ts';
import type { ClassifiedCandidate } from '../core/classify.ts';
import { hashContent } from '../core/journal.ts';
import type { JournalOperation, PreparedTransaction } from '../core/journal.ts';
import { assertFieldLengths } from '../security/policy.ts';
import { countBodyLines } from './bodies.ts';
import { parseBodyDocument, serializeBodyLine, serializeIndexTable } from './format.ts';
import { renderPending } from './pending-store.ts';
import { assertClean, scanText } from './scan.ts';

export interface AdmitOptions {
  readonly hour: UtcInstant;
  readonly now: UtcInstant;
  readonly runId: string;
  readonly candidates: readonly Candidate[];
  readonly session?: string;
  readonly idFor?: (candidate: Candidate) => string;
  /** 热区已满时暂停新增：全部候选写入 pending，不再落盘。 */
  readonly paused?: boolean;
  /** 持久化的本小时/本日已新增条数。 */
  readonly usage?: { hour: number; day: number };
  /**
   * 本轮尝试重放的原队列行。若某个候选再次被 deferred，
   * 沿用它原来的 queuedAt / session / runId，避免每次重试都把过期计时和归属重置。
   */
  readonly retryRows?: readonly PendingEntry[];
  /** 归档阶段真正删除的条目 id（trash）：正文行必须一并删除。 */
  readonly removals?: ReadonlySet<string>;
  /** 归档阶段搬家的条目 id → 目标正文文件（移冷时 facts.md → faded.md）。 */
  readonly moves?: ReadonlyMap<string, string>;
  readonly config?: MemoryConfig;
}

export interface AdmitPlan {
  readonly transaction: PreparedTransaction;
  /** 准入后的 INDEX 状态，供后续衰减计划接着算。 */
  readonly entries: readonly IndexEntry[];
  readonly counts: Pick<ArchiveCounts, 'created' | 'updated' | 'conflicted'>;
  /** 本轮真正进入待重试队列（含重放后再次 deferred 的旧行）的候选。 */
  readonly deferred: readonly ClassifiedCandidate[];
  /** 因 max_pending_rows 已满而被拒绝入队的新候选：旧队列原样保留，调用方必须告知。 */
  readonly rejectedPending: readonly ClassifiedCandidate[];
  readonly duplicated: number;
  /** 本轮新建条目的 id（按处理顺序）。 */
  readonly createdIds: readonly string[];
  /** 本轮被更新的既有条目 id（按处理顺序），供调用方返回真实 id。 */
  readonly updatedIds: readonly string[];
  /** 本轮更新/新增后的正文行映射，归档搬移时必须用它取新正文。 */
  readonly bodiesById: ReadonlyMap<string, BodyLine>;
}

const BODY_FILES = ['facts.md', 'faded.md'];
const FACTS = 'facts.md';

function defaultId(): string {
  return `m-${randomUUID().replace(/-/g, '').slice(0, 11)}`;
}

function oldValueTrace(id: string, key: string, value: string, now: UtcInstant): string {
  const detail = scanText(value, 'value').length > 0 ? 'masked' : value.slice(0, 60);
  return `${now} update ${id} key=${key} old=${detail}\n`;
}

/** 逐行替换/追加/删除，保持每个文件原有行序。 */
function rewriteBody(
  text: string,
  replacements: ReadonlyMap<string, BodyLine>,
  additions: readonly BodyLine[],
  removals: ReadonlySet<string> = new Set<string>(),
): string {
  const replaced = new Set<string>();
  const lines = text.split('\n').map(raw => {
    const line = raw.trim();
    if (!line.startsWith('- ['))
      return raw;
    const parsed = parseBodyDocument(line)[0];
    if (parsed === undefined)
      return raw;
    // 删除优先：trash 的条目必须真的从正文里消失，否则行数永远不降。
    if (removals.has(parsed.id))
      return null;
    const replacement = replacements.get(parsed.id);
    if (replacement === undefined)
      return raw;
    replaced.add(parsed.id);
    return serializeBodyLine(replacement);
  }).filter(line => line !== null);
  for (const body of additions) {
    if (replaced.has(body.id))
      continue;
    lines.push(serializeBodyLine(body));
  }
  const result = lines.map(line => line.trimEnd()).filter(line => line !== '').join('\n');
  return result === '' ? '' : `${result}\n`;
}

/**
 * 按条目所在文件重写正文：支持替换、新增、删除，以及把条目搬到另一个文件。
 *
 * `moves` 把 id 映射到目标文件：移冷（hot → faded）时正文行必须真的搬过去，
 * 之前只改 INDEX 的「区」，正文永远留在 facts.md，冷区文件列指向不存在的 faded.md。
 * `bodyById` 提供搬家所需的原始正文行。
 */
export function applyBodyChanges(
  before: Readonly<Record<string, string | null>>,
  fileOf: ReadonlyMap<string, string>,
  replacements: ReadonlyMap<string, BodyLine>,
  additions: readonly BodyLine[],
  removals: ReadonlySet<string>,
  moves: ReadonlyMap<string, string>,
  bodyById: ReadonlyMap<string, BodyLine> = new Map(),
): Record<string, string | null> {
  const after: Record<string, string | null> = { ...before };
  for (const file of BODY_FILES) {
    const fileReplacements = new Map([...replacements]
      .filter(([id]) => (fileOf.get(id) ?? FACTS) === file));
    const fileAdditions = file === FACTS ? additions : [];
    const fileRemovals = new Set([...removals].filter(id => (fileOf.get(id) ?? FACTS) === file));
    if (fileReplacements.size === 0 && fileAdditions.length === 0 && fileRemovals.size === 0)
      continue;
    after[file] = rewriteBody(before[file] ?? '', fileReplacements, fileAdditions, fileRemovals);
  }
  // 搬到另一个文件的条目：先从源文件删掉，再追加到目标文件。
  const movedIn = new Map<string, BodyLine[]>();
  for (const [id, target] of moves) {
    // 同轮被回收的条目不得再搬到目标文件，否则 INDEX 已删而正文留成孤儿行。
    if (removals.has(id))
      continue;
    if (target === (fileOf.get(id) ?? FACTS))
      continue;
    const body = replacements.get(id) ?? bodyById.get(id);
    if (body === undefined)
      continue;
    const list = movedIn.get(target) ?? [];
    list.push(body);
    movedIn.set(target, list);
    const source = fileOf.get(id) ?? FACTS;
    const text = after[source] ?? '';
    const stripped = text.split('\n')
      .filter(line => !line.trim().startsWith(`- [${id}]`))
      .join('\n');
    const trimmed = stripped.split('\n').filter(line => line.trim() !== '').join('\n');
    after[source] = trimmed === '' ? '' : `${trimmed}\n`;
  }
  for (const [target, list] of movedIn) {
    const text = after[target] ?? '';
    const extra = list.map(body => serializeBodyLine(body)).join('\n');
    const merged = [text.replace(/\n+$/, ''), extra].filter(part => part !== '').join('\n');
    after[target] = merged === '' ? '' : `${merged}\n`;
  }
  return after;
}

function bodyTexts(
  input: { readonly bodyTexts?: Readonly<Record<string, string | null>>; readonly bodyText?: string | null },
): Record<string, string | null> {
  if (input.bodyTexts && typeof input.bodyTexts === 'object')
    return { [FACTS]: input.bodyTexts[FACTS] ?? null, 'faded.md': input.bodyTexts['faded.md'] ?? null };
  return { [FACTS]: input.bodyText ?? null, 'faded.md': null };
}

export function planAdmit(input: {
  readonly entries: readonly IndexEntry[];
  readonly indexText: string | null;
  readonly bodies: readonly BodyLine[];
  /** 新版双正文输入；优先于旧版 bodyText。 */
  readonly bodyTexts?: Readonly<Record<string, string | null>>;
  readonly fileOf?: ReadonlyMap<string, string>;
  /** 兼容旧调用方：只有 facts.md 的正文文本。 */
  readonly bodyText?: string | null;
  readonly pending: readonly PendingEntry[];
  readonly pendingText: string | null;
  readonly reconcileText: string | null;
}, options: AdmitOptions): AdmitPlan {
  const config = resolveConfig(options.config);
  // 写入侧统一做敏感信息与长度校验：memory_remember、导入与 pending 重放都经过这里。
  // 标签也必须扫：之前只扫 key/value/reason，一个 gh?_… 放进标签就能原样落盘，
  // 之后每次召回都会把它注入对话。
  for (const candidate of options.candidates) {
    assertClean({
      key: candidate.key,
      value: candidate.value,
      reason: candidate.reason,
      ...Object.fromEntries(candidate.tags.map((tag, index) => [`tags[${index}]`, tag])),
    });
    assertFieldLengths(candidate, config.max_field_chars);
  }
  const existing = input.entries.flatMap(entry => {
    const body = input.bodies.find(candidate => candidate.id === entry.id);
    return body === undefined ? [] : [{ entry, body }];
  });
  const classified = classifyCandidates(options.candidates, existing);
  const quota = applyQuota(classified, config, options.usage ?? { hour: 0, day: 0 });
  // 热区拥堵只该拦住「新增」：新增会占一行新记忆，而坐实一条已有记忆的更新
  // 不增加行数。整轮清空会让本可就地更新的记忆被塞进 pending，等待期间
  // 召回读到的仍是旧值。
  const paused = options.paused === true;
  const accepted = paused ? quota.accepted.filter(item => item.kind !== 'created') : quota.accepted;
  const deferred = paused
    ? [...classified.filter(item => item.kind === 'created'), ...quota.deferred.filter(item => item.kind !== 'created')]
    : quota.deferred;
  const idFor = options.idFor ?? (() => defaultId());
  const additions: BodyLine[] = [];
  const replacements = new Map<string, BodyLine>();
  // 输入可能是调用方的 Map：保持同一引用，后续 fileOf 查询才会看到新条目。
  const fileOf = (input.fileOf ?? new Map<string, string>()) as Map<string, string>;
  const nextEntries: IndexEntry[] = [...input.entries];
  const traces: string[] = [];
  const capacityDeferred: ClassifiedCandidate[] = [];
  const createdIds: string[] = [];
  const updatedIds: string[] = [];
  const bodiesById = new Map(input.bodies.map(body => [body.id, body] as const));
  // facts_max_lines 是准入硬上限：超限时本轮新增退回 pending，而不是把正文撑爆。
  // memory_max_entries 是总容量天花板：INDEX 条数顶到它时同样退回 pending，
  // 否则热区/正文各自没满，总条数却能无限增长。
  const before = bodyTexts(input);
  let factsLines = countBodyLines(before).facts;
  let totalEntries = input.entries.length;
  let created = 0;
  let updated = 0;
  for (const item of accepted) {
    if (item.kind === 'duplicate')
      continue;
    const { candidate } = item;
    if (item.kind === 'created') {
      if (factsLines >= config.facts_max_lines || totalEntries >= config.memory_max_entries) {
        capacityDeferred.push(item);
        continue;
      }
      factsLines += 1;
      totalEntries += 1;
      const id = idFor(candidate);
      const body: BodyLine = {
        id,
        key: candidate.key,
        value: candidate.value,
        reason: candidate.reason,
        tags: candidate.tags,
        eventAt: candidate.event_at,
        observedAt: options.now,
        updatedAt: options.now,
      };
      additions.push(body);
      bodiesById.set(id, body);
      fileOf.set(id, FACTS);
      nextEntries.push({
        id, file: FACTS, zone: 'hot', tags: candidate.tags,
        lastReinforcedAt: options.now, rep: 0, confidence: candidate.confidence,
        pin: candidate.pin, fadeCandidateAt: null, fadedAt: null,
        createdAt: options.now, topic: candidate.key, summary: candidate.value,
      });
      createdIds.push(id);
      created += 1;
      continue;
    }
    const targetId = item.existingId;
    const old = targetId === null ? undefined : input.bodies.find(body => body.id === targetId);
    const entryIndex = targetId === null ? -1 : nextEntries.findIndex(entry => entry.id === targetId);
    if (targetId === null || old === undefined || entryIndex < 0)
      continue;
    const updatedBody: BodyLine = {
      ...old,
      value: candidate.value,
      reason: candidate.reason,
      tags: candidate.tags,
      eventAt: candidate.event_at ?? old.eventAt,
      updatedAt: options.now,
    };
    replacements.set(targetId, updatedBody);
    bodiesById.set(targetId, updatedBody);
    updatedIds.push(targetId);
    nextEntries[entryIndex] = {
      ...nextEntries[entryIndex]!,
      summary: candidate.value,
      confidence: candidate.confidence,
      // 置顶不能被一次普通更新抹掉：memory_remember 默认 pin=false，
      // 直接覆盖会让「置顶」只生效一次，之后照常参与移冷与删除。
      pin: candidate.pin === true ? true : nextEntries[entryIndex]!.pin,
      tags: candidate.tags,
      // 用户确认 D1「以最新记忆为主」：写入新值视为刚更新的新鲜记忆，
      // 刷新衰减龄并清掉旧的移冷候选，避免新值一落盘就按旧龄被移冷/删除。
      lastReinforcedAt: options.now,
      rep: 0,
      fadeCandidateAt: null,
    };
    traces.push(oldValueTrace(targetId, old.key, old.value, options.now));
    updated += 1;
  }
  // pending 行数硬上限：队列满时拒绝新来的候选入队，已有队列行原样保留。
  // 用户确认 D2：不淘汰旧数据；被拒候选通过返回值与 reconcile.log 明确报告。
  let pendingRows: PendingEntry[] = [...input.pending];
  const allDeferred = [...deferred, ...capacityDeferred];
  // 已经在队列里的候选不再重新入队：原样保留（连同原 queuedAt / session / runId）。
  const alreadyQueued = new Set(input.pending.map(row => `${row.candidate.key}\u0000${row.candidate.value}`));
  const retryByKey = new Map<string, PendingEntry>((options.retryRows ?? []).map(row => [
    `${row.candidate.key}\u0000${row.candidate.value}`,
    row,
  ] as const));
  const queuedDeferred: ClassifiedCandidate[] = [];
  const rejectedPending: ClassifiedCandidate[] = [];
  for (const item of allDeferred) {
    const key = `${item.candidate.key}\u0000${item.candidate.value}`;
    if (alreadyQueued.has(key)) {
      queuedDeferred.push(item);
      continue;
    }
    const previous = retryByKey.get(key);
    if (previous === undefined && pendingRows.length >= config.max_pending_rows) {
      rejectedPending.push(item);
      continue;
    }
    pendingRows.push(previous === undefined
      ? {
        candidate: item.candidate,
        status: { kind: 'queued' },
        queuedAt: options.now,
        session: options.session ?? 'archive',
        runId: options.runId,
      }
      : {
        candidate: item.candidate,
        status: { kind: 'queued' },
        queuedAt: previous.queuedAt,
        session: previous.session,
        runId: previous.runId,
      });
    queuedDeferred.push(item);
  }
  const indexAfter = nextEntries.length === 0 ? null : serializeIndexTable(nextEntries);
  // 归档阶段的状态流转（移冷 / 拥挤降级 / 删除）也要落到正文：
  // 之前只改 INDEX，正文行留着占 facts_max_lines 名额，报告却写「删除 N」。
  const removals: ReadonlySet<string> = options.removals ?? new Set<string>();
  const moves: ReadonlyMap<string, string> = options.moves ?? new Map<string, string>();
  const after: Record<string, string | null> = { ...before };
  if (created + updated > 0 || removals.size > 0 || moves.size > 0) {
    const bodyById = new Map(input.bodies.map(body => [body.id, body] as const));
    const next = applyBodyChanges(before, fileOf, replacements, additions, removals, moves, bodyById);
    for (const file of BODY_FILES)
      after[file] = next[file] ?? null;
  }
  // 空队列也必须写回空文件：返回 null 会让事务跳过该目标，旧 queued 行永远留在盘上。
  const pendingAfter = renderPending(pendingRows);
  const auditLines = rejectedPending.length === 0
    ? []
    : [`${options.now} pending-full rejected=${rejectedPending.length} runId=${options.runId}\n`];
  const reconcileAfter = traces.length === 0 && auditLines.length === 0
    ? input.reconcileText
    : `${input.reconcileText ?? ''}${auditLines.join('')}${traces.join('')}`;
  const operations: JournalOperation[] = [];
  const push = (phase: JournalOperation['phase'], target: string, original: string | null, updatedText: string | null): void => {
    if (updatedText === null || updatedText === original)
      return;
    // 原本就没有 pending.md 且本次仍为空时，不必产生一个空文件写入。
    if (target === 'pending.md' && updatedText === '' && (original === null || original === ''))
      return;
    operations.push({
      sequence: operations.length + 1, phase, target,
      beforeHash: hashContent(original), afterHash: hashContent(updatedText), payload: updatedText,
    });
  };
  push('index', 'INDEX.md', input.indexText, indexAfter);
  for (const file of BODY_FILES)
    push('body', file, before[file] ?? null, after[file] ?? null);
  push('pending', 'pending.md', input.pendingText, pendingAfter);
  push('report', 'reconcile.log', input.reconcileText, reconcileAfter);
  return {
    transaction: { runId: options.runId, hour: options.hour, archiveVersion: '1', operations },
    entries: nextEntries,
    counts: { created, updated, conflicted: 0 },
    deferred: queuedDeferred,
    rejectedPending,
    duplicated: accepted.filter(item => item.kind === 'duplicate').length,
    createdIds,
    updatedIds,
    bodiesById,
  };
}
