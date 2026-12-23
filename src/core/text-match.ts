/**
 * 召回文本匹配原语（纯函数叶子模块，不依赖 recall.ts / ranking.ts）：
 * - 时间提示解析：按 `display_timezone` 的日界/周界/月界计算窗口，支持“最近 N 天/周/月”、
 *   “上周到今天”这类区间；只认独立时间表达，引号内文案与“最近记住”不触发（B5/B8/B14）。
 * - 标签匹配：保留 exact > prefix，支持连字符/下划线/空格的短语标签 exact（B9）。
 * - 摘要词命中：CJK 按子串，拉丁/数字按完整词边界，忽略纯数字与单字符/短拉丁词（B7）。
 */
import { DEFAULT_CONFIG } from '../config.ts';
import { isCjkText, normalizePhrase, phraseAtoms, splitScriptRuns, tokenizeSource } from './tokenize.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** 一个连续的闭区间时间窗（ISO 字符串）。 */
export interface TimeWindowRange {
  readonly since: string;
  readonly until: string;
}

export interface TimeHint {
  readonly label: string;
  /** 所有窗口的并集包络（最小 since / 最大 until）；取真实并集判定时优先看 windows。 */
  readonly since: string;
  readonly until: string;
  /**
   * 多窗且互不连续时的真实并集（合并重叠后按时间排序）；「上周到今天」这类连接区间
   * 语义上是连续范围，不设置该字段，直接按 since/until 包络判定。
   */
  readonly windows?: readonly TimeWindowRange[];
}

export function normalizeToken(token: string): string {
  return token.trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// 时区日历：全部通过 Intl 的 IANA 时区取当地年月日/星期，不依赖宿主本地时区。
// ---------------------------------------------------------------------------

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function zonedPartsAt(epochMs: number, timeZone: string): ZonedParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(epochMs));
  const value = (type: string): number => {
    const found = parts.find(part => part.type === type);
    return found === undefined ? 0 : Number(found.value);
  };
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

function zoneOffsetAt(epochMs: number, timeZone: string): number {
  const parts = zonedPartsAt(epochMs, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return asUtc - Math.floor(epochMs / 1000) * 1000;
}

/** 指定时区里某当地日期 00:00 对应的 UTC 毫秒（跨 DST 时迭代收敛到合法时刻）。 */
function zonedMidnightMs(year: number, month: number, day: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day);
  let instant = wall - zoneOffsetAt(wall, timeZone);
  for (let round = 0; round < 2; round += 1) {
    const next = wall - zoneOffsetAt(instant, timeZone);
    if (next === instant)
      break;
    instant = next;
  }
  return instant;
}

function civilFromEpoch(ms: number): CivilDate {
  const date = new Date(ms);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

function addDays(date: CivilDate, days: number): CivilDate {
  return civilFromEpoch(Date.UTC(date.year, date.month - 1, date.day + days));
}

function weekdayOf(date: CivilDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function midnightOf(date: CivilDate, timeZone: string): number {
  return zonedMidnightMs(date.year, date.month, date.day, timeZone);
}

// ---------------------------------------------------------------------------
// 时间窗构造
// ---------------------------------------------------------------------------

interface TimeWindow {
  readonly label: string;
  readonly sinceMs: number;
  readonly untilMs: number;
}

interface RawTimeWindow extends TimeWindow {
  readonly start: number;
  readonly end: number;
}

const TIME_NUMBER_PATTERN = '\\d{1,4}|[零〇一二两三四五六七八九十百]+|几';
const TIME_UNIT_PATTERN = '个小时|小时|分钟|个月|星期|礼拜|天|日|周|月|年';
const RECENT_DURATION_TOKEN_RE = new RegExp(`^最近\\s*(?:(${TIME_NUMBER_PATTERN})\\s*)?(${TIME_UNIT_PATTERN})$`);
const DURATION_TOKEN_RE = new RegExp(`^(?:(${TIME_NUMBER_PATTERN})\\s*)?(${TIME_UNIT_PATTERN})$`);

function parseCountText(raw: string): number | null {
  if (/^\d+$/.test(raw))
    return Number.parseInt(raw, 10);
  const digits: Record<string, number> = {
    零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };
  let total = 0;
  let current = 0;
  let saw = false;
  for (const char of raw) {
    if (char === '百') {
      total += (current === 0 ? 1 : current) * 100;
      current = 0;
      saw = true;
    }
    else if (char === '十') {
      total += (current === 0 ? 1 : current) * 10;
      current = 0;
      saw = true;
    }
    else if (Object.hasOwn(digits, char)) {
      current = digits[char] as number;
      saw = true;
    }
    else {
      return null;
    }
  }
  return saw ? total + current : null;
}

function recentWindow(
  numberText: string | undefined,
  unit: string | undefined,
  nowMs: number,
  today: CivilDate,
  timeZone: string,
): TimeWindow {
  const vague = numberText === '几';
  let count = 1;
  if (numberText !== undefined && !vague) {
    const parsed = parseCountText(numberText);
    if (parsed === null)
      return { label: '最近7天', sinceMs: nowMs - 7 * DAY_MS, untilMs: nowMs };
    if (parsed <= 0) {
      // 「最近0天」按当天窗口（当天 00:00 → now），不再回落成最近 7 天。
      const resolvedUnit = unit ?? '天';
      if (resolvedUnit === '小时' || resolvedUnit === '个小时')
        return { label: `最近0${resolvedUnit}`, sinceMs: nowMs, untilMs: nowMs };
      return dayWindow('今天', nowMs, today, timeZone);
    }
    count = parsed;
  }
  const resolvedUnit = unit ?? '天';
  // 未写数量（仅“最近”）按 7 天；泛指“几”按各单位的轻量默认值。
  const amount = (perUnit: number, defaultWhenBare: number, defaultWhenVague: number): number => {
    if (numberText === undefined)
      return defaultWhenBare;
    if (vague)
      return defaultWhenVague;
    return count * perUnit;
  };
  if (resolvedUnit === '小时' || resolvedUnit === '个小时') {
    const hours = Math.min(Math.max(Math.round(amount(1, 1, 3)), 1), 24 * 365);
    return { label: `最近${hours}小时`, sinceMs: nowMs - hours * HOUR_MS, untilMs: nowMs };
  }
  let days: number;
  switch (resolvedUnit) {
    case '周':
    case '星期':
    case '礼拜':
      days = amount(7, 7, 14);
      break;
    case '个月':
    case '月':
      days = amount(30, 30, 60);
      break;
    case '年':
      days = amount(365, 365, 365);
      break;
    default:
      days = amount(1, 7, 7);
      break;
  }
  const bounded = Math.min(Math.max(Math.round(days), 1), 365);
  return { label: `最近${bounded}天`, sinceMs: nowMs - bounded * DAY_MS, untilMs: nowMs };
}

function dayWindow(kind: '今天' | '昨天' | '前天', nowMs: number, today: CivilDate, timeZone: string): TimeWindow {
  const offset = kind === '今天' ? 0 : kind === '昨天' ? -1 : -2;
  const day = addDays(today, offset);
  const sinceMs = midnightOf(day, timeZone);
  const untilMs = kind === '今天' ? nowMs : midnightOf(addDays(today, offset + 1), timeZone);
  return { label: kind, sinceMs, untilMs };
}

function weekWindow(kind: '本周' | '这周' | '上周', nowMs: number, today: CivilDate, timeZone: string): TimeWindow {
  const offset = (weekdayOf(today) + 6) % 7;
  const monday = addDays(today, -offset);
  if (kind === '上周') {
    return { label: '上周', sinceMs: midnightOf(addDays(monday, -7), timeZone), untilMs: midnightOf(monday, timeZone) };
  }
  return { label: '本周', sinceMs: midnightOf(monday, timeZone), untilMs: nowMs };
}

function monthWindow(kind: '上个月' | '这个月', nowMs: number, today: CivilDate, timeZone: string): TimeWindow {
  const firstThis = zonedMidnightMs(today.year, today.month, 1, timeZone);
  if (kind === '上个月')
    return { label: '上个月', sinceMs: zonedMidnightMs(today.year, today.month - 1, 1, timeZone), untilMs: firstThis };
  return { label: '这个月', sinceMs: firstThis, untilMs: nowMs };
}

function fixedWindow(word: string, nowMs: number, today: CivilDate, timeZone: string): TimeWindow {
  switch (word) {
    case '前天':
    case '昨天':
    case '今天':
      return dayWindow(word, nowMs, today, timeZone);
    case '上周':
    case '本周':
    case '这周':
      return weekWindow(word, nowMs, today, timeZone);
    case '上月':
    case '上个月':
      return monthWindow('上个月', nowMs, today, timeZone);
    case '本月':
    case '这个月':
      return monthWindow('这个月', nowMs, today, timeZone);
    default:
      return dayWindow('今天', nowMs, today, timeZone);
  }
}

// ---------------------------------------------------------------------------
// 原文解析（优先）：去掉引号内文案，只认独立时间表达，支持区间
// ---------------------------------------------------------------------------

function maskQuotedText(text: string): string {
  let masked = text;
  const patterns: readonly RegExp[] = [
    /「[^」]*」/g, /『[^』]*』/g, /“[^”]*”/g, /‘[^’]*’/g, /《[^》]*》/g, /`[^`]*`/g, /"[^"]*"/g,
  ];
  for (const pattern of patterns)
    masked = masked.replace(pattern, match => ' '.repeat(match.length));
  return masked;
}

const RECENT_CONTINUATIONS: readonly string[] = [
  '的', '在', '有', '很', '都', '总', '一直', '还', '也', '又', '没',
  '怎么', '怎样', '怎么样', '咋', '如何', '什么', '啥', '哪', '谁', '几', '多少', '多久', '何时', '时候', '以来',
  '发生', '过得', '忙', '好', '这', '那', '些', '一些', '几次', '一次', '新', '变化', '进展', '情况', '状态',
  '问题', '讨论', '聊', '问', '说', '做', '去', '买', '吃', '看', '玩', '用', '学', '写', '改',
  '更新', '调整', '修复', '发布', '上线', '出', '来', '回', '开始', '结束', '完', '吗', '呢', '过',
];

/**
 * “最近”只有独立出现（后面是标点/空白/结尾），或接常见时间副词/助词/疑问/动词时才当作时间表达；
 * “最近记住”“最近查看”这类 UI 文案里的复合词不触发。
 */
function recentStandsAlone(rest: string): boolean {
  const trimmed = rest.replace(/^\s+/u, '');
  if (trimmed === '')
    return true;
  const first = [...trimmed][0] as string;
  if (!isCjkText(first))
    return /[\p{P}\p{S}\s]/u.test(first);
  return RECENT_CONTINUATIONS.some(word => trimmed.startsWith(word));
}

function scanMaskedWindows(masked: string, nowMs: number, today: CivilDate, timeZone: string): RawTimeWindow[] {
  const windows: RawTimeWindow[] = [];
  const scanner = new RegExp(`最近\\s*(?:(${TIME_NUMBER_PATTERN})\\s*)?(${TIME_UNIT_PATTERN})|最近`, 'g');
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(masked)) !== null) {
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    if (raw === '最近') {
      if (!recentStandsAlone(masked.slice(end)))
        continue;
      windows.push({ ...recentWindow(undefined, undefined, nowMs, today, timeZone), start, end });
      continue;
    }
    windows.push({ ...recentWindow(match[1], match[2], nowMs, today, timeZone), start, end });
  }
  const fixed = /前天|昨天|今天|上个月|这个月|上周|本周|这周|上月|本月/g;
  while ((match = fixed.exec(masked)) !== null) {
    const raw = match[0];
    const start = match.index;
    windows.push({ ...fixedWindow(raw, nowMs, today, timeZone), start, end: start + raw.length });
  }
  windows.sort((left, right) => left.start - right.start);
  return windows;
}

const RANGE_CONNECTOR = /^\s*(?:到|至|~|～|—|–|-|to|until|through)\s*$/i;

/**
 * 把单个或多个时间窗合成为一个提示：
 * - 用“到/至/…”连接的是连续区间，按首尾包络判定；
 * - 无连接词的多个窗口按真实并集判定（windows 只保留合并后的离散窗口，不覆盖中间空档）；
 * - label 始终按原始顺序拼接，since/until 保持并集包络以兼容既有调用方。
 */
function hintFromWindows(windows: readonly (TimeWindow & { readonly start?: number; readonly end?: number })[], maskedText: string | undefined): TimeHint | null {
  const present = windows.filter(window => Number.isFinite(window.sinceMs) && Number.isFinite(window.untilMs));
  if (present.length === 0)
    return null;
  if (present.length === 1) {
    const only = present[0] as TimeWindow;
    return { label: only.label, since: new Date(only.sinceMs).toISOString(), until: new Date(only.untilMs).toISOString() };
  }
  const ordered = [...present].sort((left, right) => (left.start ?? 0) - (right.start ?? 0));
  let allConnected = maskedText !== undefined;
  if (allConnected) {
    const source = maskedText as string;
    for (let index = 0; index + 1 < ordered.length; index += 1) {
      const left = ordered[index] as TimeWindow & { start?: number; end?: number };
      const right = ordered[index + 1] as TimeWindow & { start?: number; end?: number };
      if (left.end === undefined || right.start === undefined || right.start < left.end
        || !RANGE_CONNECTOR.test(source.slice(left.end, right.start))) {
        allConnected = false;
        break;
      }
    }
  }
  const unique: TimeWindow[] = [];
  for (const window of ordered) {
    if (!unique.some(item => item.sinceMs === window.sinceMs && item.untilMs === window.untilMs && item.label === window.label))
      unique.push(window);
  }
  if (unique.length === 1) {
    const only = unique[0] as TimeWindow;
    return { label: only.label, since: new Date(only.sinceMs).toISOString(), until: new Date(only.untilMs).toISOString() };
  }
  const sinceMs = Math.min(...unique.map(window => window.sinceMs));
  const untilMs = Math.max(...unique.map(window => window.untilMs));
  const label = unique.map(window => window.label).join(allConnected ? '到' : '、');
  if (allConnected) {
    return {
      label,
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
    };
  }
  const merged: { sinceMs: number; untilMs: number }[] = [];
  for (const window of [...unique].sort((left, right) => left.sinceMs - right.sinceMs || left.untilMs - right.untilMs)) {
    const last = merged[merged.length - 1];
    if (last !== undefined && window.sinceMs <= last.untilMs) {
      if (window.untilMs > last.untilMs)
        last.untilMs = window.untilMs;
    }
    else {
      merged.push({ sinceMs: window.sinceMs, untilMs: window.untilMs });
    }
  }
  if (merged.length <= 1) {
    return {
      label,
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
    };
  }
  return {
    label,
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    windows: merged.map(window => ({
      since: new Date(window.sinceMs).toISOString(),
      until: new Date(window.untilMs).toISOString(),
    })),
  };
}

// ---------------------------------------------------------------------------
// tokens-only 兜底（手写 tokens / 拷贝后丢失原文时）：只认完整时间词，绝不从任意位置捡数字
// ---------------------------------------------------------------------------

const FIXED_TIME_WORDS: ReadonlySet<string> = new Set([
  '前天', '昨天', '今天', '本周', '这周', '上周', '上月', '本月', '上个月', '这个月',
]);
const SEPARATE_UNITS: ReadonlySet<string> = new Set([
  '天', '日', '周', '星期', '礼拜', '个月', '月', '年', '小时', '个小时', '分钟',
]);

function tokenWindows(tokens: readonly string[], nowMs: number, today: CivilDate, timeZone: string): TimeWindow[] {
  const windows: TimeWindow[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const raw = tokens[index]!.trim();
    if (raw === '')
      continue;
    if (raw === '最近') {
      const next = index + 1 < tokens.length ? tokens[index + 1]!.trim() : '';
      if (next === '') {
        windows.push(recentWindow(undefined, undefined, nowMs, today, timeZone));
        continue;
      }
      if (/^\d{1,4}$/.test(next) || /^[零〇一二两三四五六七八九十百]+$/.test(next)) {
        let unit: string | undefined;
        const unitToken = index + 2 < tokens.length ? tokens[index + 2]!.trim() : '';
        if (SEPARATE_UNITS.has(unitToken))
          unit = unitToken;
        windows.push(recentWindow(next, unit, nowMs, today, timeZone));
        continue;
      }
      if (next === '几') {
        let unit: string | undefined;
        const unitToken = index + 2 < tokens.length ? tokens[index + 2]!.trim() : '';
        if (SEPARATE_UNITS.has(unitToken))
          unit = unitToken;
        windows.push(recentWindow(next, unit, nowMs, today, timeZone));
        continue;
      }
      const compact = DURATION_TOKEN_RE.exec(next);
      if (compact !== null) {
        windows.push(recentWindow(compact[1], compact[2], nowMs, today, timeZone));
        continue;
      }
      // 后面不是时长/独立边界（如“最近 记住”被拆成两个 token）：不当作时间表达。
      continue;
    }
    if (raw.startsWith('最近')) {
      const compact = RECENT_DURATION_TOKEN_RE.exec(raw);
      if (compact !== null)
        windows.push(recentWindow(compact[1], compact[2], nowMs, today, timeZone));
      continue;
    }
    if (FIXED_TIME_WORDS.has(raw))
      windows.push(fixedWindow(raw, nowMs, today, timeZone));
  }
  return windows;
}

/**
 * 解析时间提示。
 * @param tokens 查询词；由 `tokenize()` 原样产出时，即使不传 `text` 也能通过 WeakMap 取回原文按原文规则解析。
 * @param now 当前时刻（Date 或 ISO 字符串）。
 * @param timeZone IANA 时区，默认 `DEFAULT_CONFIG.display_timezone`（Asia/Shanghai），不看宿主本地时区。
 * @param text 原始查询文本（应当只含当前用户消息）；省略时回退 tokens-only 规则。
 */
export function parseTimeHint(
  tokens: readonly string[],
  now: Date | string = new Date(),
  timeZone: string = DEFAULT_CONFIG.display_timezone,
  text?: string,
): TimeHint | null {
  const list: readonly string[] = Array.isArray(tokens) ? tokens.filter((token: string) => typeof token === 'string') : [];
  // 调用方可能传 ISO 字符串（UtcInstant），统一转成 Date 再算窗口。
  const current = now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (!Number.isFinite(current.getTime()))
    return null;
  const nowMs = current.getTime();
  const parts = zonedPartsAt(nowMs, timeZone);
  const today: CivilDate = { year: parts.year, month: parts.month, day: parts.day };
  const rawText = typeof text === 'string' && text.trim() !== '' ? text : tokenizeSource(tokens);
  if (rawText !== undefined) {
    const masked = maskQuotedText(rawText);
    return hintFromWindows(scanMaskedWindows(masked, nowMs, today, timeZone), masked);
  }
  if (list.length === 0)
    return null;
  return hintFromWindows(tokenWindows(list, nowMs, today, timeZone), undefined);
}

// ---------------------------------------------------------------------------
// 标签精确/前缀匹配（B9）
// ---------------------------------------------------------------------------

function hasAtomSequence(runs: readonly string[], atoms: readonly string[]): boolean {
  if (atoms.length === 0 || runs.length < atoms.length)
    return false;
  for (let start = 0; start + atoms.length <= runs.length; start += 1) {
    let equal = true;
    for (let offset = 0; offset < atoms.length; offset += 1) {
      if (runs[start + offset] !== atoms[offset]) {
        equal = false;
        break;
      }
    }
    if (equal)
      return true;
  }
  return false;
}

/**
 * 原文短语块里的标签短语：命中窗口两侧只能是块边界或 CJK 文字。
 * 这样“使用 dsh-memory 插件”/“使用dsh-memory插件”可 exact，而
 * “x-dsh-memory”/“dsh-memoryx”里的更长拉丁标识符不会被当成完整标签。
 */
function hasTagPhrase(runs: readonly string[], atoms: readonly string[]): boolean {
  if (atoms.length === 0 || runs.length < atoms.length)
    return false;
  for (let start = 0; start + atoms.length <= runs.length; start += 1) {
    let equal = true;
    for (let offset = 0; offset < atoms.length; offset += 1) {
      if (runs[start + offset] !== atoms[offset]) {
        equal = false;
        break;
      }
    }
    if (!equal)
      continue;
    const before = runs[start - 1];
    const after = runs[start + atoms.length];
    if ((before === undefined || isCjkText(before)) && (after === undefined || isCjkText(after)))
      return true;
  }
  return false;
}

/** 原文里的一个脚本 run 及其在原文中的 UTF-16 区间。 */
interface PositionedRun {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

/**
 * 原文 → 允许连字符/下划线/空白连接的短语块，并保留每个 run 的原文位置。
 * 标点/换行等硬分隔会切断短语；每块是脚本 run 序列：
 * "使用dsh-memory插件" → [{使用}, {dsh}, {memory}, {插件}]。
 */
function positionedRunsByChunk(text: string): PositionedRun[][] {
  const chunks: PositionedRun[][] = [];
  for (const chunkMatch of text.matchAll(/[\p{L}\p{N}\s_-]+/gu)) {
    const chunk = chunkMatch[0];
    const base = chunkMatch.index ?? 0;
    const runs: PositionedRun[] = [];
    for (const partMatch of chunk.matchAll(/[^\s_-]+/gu)) {
      const part = partMatch[0];
      let offset = base + (partMatch.index ?? 0);
      for (const run of splitScriptRuns(part)) {
        runs.push({ text: run, start: offset, end: offset + run.length });
        offset += run.length;
      }
    }
    if (runs.length > 0)
      chunks.push(runs);
  }
  return chunks;
}

/** 原文 → 允许连字符/下划线/空白连接的短语块（每块是脚本 run 文本序列）。 */
function phraseRunsByChunk(text: string): string[][] {
  return positionedRunsByChunk(text.toLowerCase()).map(runs => runs.map(run => run.text));
}

/**
 * 标签短语在原文中的全部 exact 出现区间（与 matchTags/hasTagPhrase 同一边界规则）：
 * 标签原子序列在短语块内连续出现，且前后相邻 run 只能是块边界或 CJK 文字。
 * 排序层用它替代无边界 indexOf，避免更长标识符（dsh-memory-legacy / xdsh-memory /
 * memory_recall_v2 / OpenCode GoPro / dsh-memoryx）让较短标签拿 exact。
 */
export function findTagPhraseSpans(text: string, tag: string): { readonly start: number; readonly end: number }[] {
  if (typeof text !== 'string' || text === '' || typeof tag !== 'string')
    return [];
  const atoms = phraseAtoms(tag);
  if (atoms.length === 0)
    return [];
  const spans: { readonly start: number; readonly end: number }[] = [];
  for (const runs of positionedRunsByChunk(text.toLowerCase())) {
    for (let start = 0; start + atoms.length <= runs.length; start += 1) {
      let matched = true;
      let spanStart = runs[start]!.start;
      let spanEnd = runs[start]!.end;
      let touchesLeft = true;
      let touchesRight = true;
      for (let offset = 0; offset < atoms.length; offset += 1) {
        const atom = atoms[offset]!;
        const run = runs[start + offset]!;
        if (isCjkText(atom)) {
          // 中文没有词间分隔：CJK 原子在 CJK run 内按子串匹配（紧邻汉字仍算独立出现），
          // 与普通 token/摘要的“中文子串”口径一致；示例“检查记忆插件记忆的…”仍命中「记忆插件」。
          const at = run.text.indexOf(atom);
          if (at < 0) {
            matched = false;
            break;
          }
          if (offset === 0) {
            spanStart = run.start + at;
            touchesLeft = at === 0;
          }
          if (offset === atoms.length - 1) {
            spanEnd = run.start + at + atom.length;
            touchesRight = spanEnd === run.end;
          }
          else if (at + atom.length < run.text.length) {
            matched = false; // 同一 run 内还有后续内容却要接下一个原子：不支持跨原子同 run 拆分
            break;
          }
        }
        else {
          if (run.text !== atom) {
            matched = false;
            break;
          }
          if (offset === 0)
            spanStart = run.start;
          if (offset === atoms.length - 1)
            spanEnd = run.end;
        }
      }
      if (!matched)
        continue;
      const before = runs[start - 1];
      const after = runs[start + atoms.length];
      const beforeOk = !touchesLeft || before === undefined || isCjkText(before.text);
      const afterOk = !touchesRight || after === undefined || isCjkText(after.text);
      if (beforeOk && afterOk)
        spans.push({ start: spanStart, end: spanEnd });
    }
  }
  return spans;
}

/** 最强标签匹配：任一 exact 即 exact，否则任一 prefix 即 prefix。 */
export function matchTags(tags: readonly string[], tokens: readonly string[], text?: string): 'exact' | 'prefix' | null {
  const needles = (Array.isArray(tokens) ? tokens : [])
    .filter((token): token is string => typeof token === 'string')
    .map(normalizeToken)
    .filter(token => token !== '');
  if (needles.length === 0)
    return null;
  const needleKeys = needles.map(normalizePhrase).filter(key => key !== '');
  if (needleKeys.length === 0)
    return null;
  const rawText = typeof text === 'string' && text.trim() !== '' ? text : tokenizeSource(tokens);
  const chunks = rawText === undefined ? null : phraseRunsByChunk(rawText);
  // 没有原文时的兜底：把 tokens 拆成原子序列，用相邻原子识别短语（tokens 来自 tokenize 时原子词在前）。
  const flatAtoms = chunks === null
    ? (Array.isArray(tokens) ? tokens : []).flatMap(token => typeof token === 'string' ? phraseAtoms(token) : [])
    : [];
  let sawPrefix = false;
  for (const tag of Array.isArray(tags) ? tags : []) {
    if (typeof tag !== 'string')
      continue;
    const tagKey = normalizePhrase(tag);
    if (tagKey === '')
      continue;
    const atoms = phraseAtoms(tag);
    if (atoms.length === 0)
      continue;
    if (needleKeys.includes(tagKey))
      return 'exact';
    if (chunks !== null) {
      if (chunks.some(runs => hasTagPhrase(runs, atoms)))
        return 'exact';
    }
    else if (hasAtomSequence(flatAtoms, atoms)) {
      return 'exact';
    }
    if (!sawPrefix && needleKeys.some(needle => tagKey.startsWith(needle)))
      sawPrefix = true;
  }
  return sawPrefix ? 'prefix' : null;
}

// ---------------------------------------------------------------------------
// 摘要词命中（B7）
// ---------------------------------------------------------------------------

const DIGIT_ONLY = /^\p{N}+$/u;
const LETTER = /\p{L}/u;
// 拉丁词边界：只有拉丁字母与数字算词内字符；CJK 紧邻（“修复bug后”）算词边界。
const WORD_CHAR = /[\p{Script=Latin}\p{N}]/u;

/**
 * 摘要按文字种类拆出的拉丁/数字整词（小写）：只含拉丁字母与数字的连续 run，
 * 与 countSummaryWordHits 的整词边界同一口径。例：
 * "今天修复bug后重新发布" → ["bug"]；"已安装dsh-memory插件" → ["dsh","memory"]。
 */
export function splitSummaryWords(summary: string): string[] {
  if (typeof summary !== 'string' || summary === '')
    return [];
  const words: string[] = [];
  for (const match of summary.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
    // 与 tokenize/countSummaryWordHits 同源：先按文字种类拆段，拉丁/数字整词不吞并相邻汉字；
    // 仅保留非 CJK run（“今天修复bug后重新发布” → ["bug"]，“已安装dsh-memory插件” → ["dsh","memory"]）。
    for (const run of splitScriptRuns(match[0])) {
      if (run !== '' && !isCjkText(run))
        words.push(run);
    }
  }
  return words;
}

function letterCount(token: string): number {
  let letters = 0;
  for (const char of token) {
    if (LETTER.test(char))
      letters += 1;
  }
  return letters;
}

function containsStandaloneWord(haystack: string, needle: string): boolean {
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from);
    if (index < 0)
      return false;
    const before = index > 0 ? haystack[index - 1] : undefined;
    const afterIndex = index + needle.length;
    const after = afterIndex < haystack.length ? haystack[afterIndex] : undefined;
    const beforeIsWord = before !== undefined && WORD_CHAR.test(before);
    const afterIsWord = after !== undefined && WORD_CHAR.test(after);
    if (!beforeIsWord && !afterIsWord)
      return true;
    from = index + 1;
  }
  return false;
}

/**
 * 摘要里出现的不同查询词个数（大小写不敏感，重复词去重）：
 * - 含 CJK 的词按子串（至少 2 个 CJK 字符）；例如 "配置" 命中 "默认配置已调整"。
 * - 其余按完整词边界匹配，且至少 3 个字母；纯数字与 "bu"/"ug"/"2"/"0" 这类碎片不计。
 *   "bug" 命中 "修复 bug"，但不命中 "debugging"；"go" 不命中 "Google"。
 */
export function countSummaryWordHits(summary: string, tokens: readonly string[]): number {
  if (typeof summary !== 'string' || summary === '' || !Array.isArray(tokens))
    return 0;
  const haystack = summary.toLowerCase();
  const seen = new Set<string>();
  let hits = 0;
  for (const token of tokens) {
    if (typeof token !== 'string')
      continue;
    const needle = normalizeToken(token);
    if (needle === '' || seen.has(needle))
      continue;
    seen.add(needle);
    if (isCjkText(needle)) {
      let cjk = 0;
      for (const char of needle) {
        if (isCjkText(char))
          cjk += 1;
      }
      if (cjk < 2)
        continue;
      if (haystack.includes(needle))
        hits += 1;
      continue;
    }
    if (DIGIT_ONLY.test(needle) || letterCount(needle) < 3)
      continue;
    if (containsStandaloneWord(haystack, needle))
      hits += 1;
  }
  return hits;
}
