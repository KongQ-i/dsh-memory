/**
 * 外部记忆发现与转换。
 *
 * 扫描本机已知的记忆目录：DSH 原生格式（INDEX.md + facts.md），以及 Qoder /
 * Qoder-CN / Claude / WorkBuddy 的 markdown 记忆。每个源先描述成元数据；
 * 真正写入由 tools 层复用 `rememberCandidate` 完成，因此去重、配额、事务、
 * 锁与旧值留痕全部沿用既有实现。
 *
 * 本模块只读：扫描不会修改任何文件。
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, basename, extname, resolve } from 'node:path';
import { homedir } from 'node:os';
import type { BodyLine, Candidate, Confidence, IndexEntry } from '../contracts.ts';
import type { MemoryConfig } from '../config.ts';
import { resolveConfig } from '../config.ts';
import { parseBodyDocument, parseIndexTable } from '../storage/format.ts';
import { containsSecret } from '../storage/scan.ts';
import { assertFieldLengths } from '../security/policy.ts';
import { truncateToTokens } from '../storage/tokens.ts';

export type ImportOrigin = 'dsh' | 'qoder' | 'qoder-cn' | 'claude' | 'workbuddy';
export type ImportFormat = 'dsh-index' | 'markdown';

export interface ImportSource {
  /** 稳定标识，apply 时用它选中来源。 */
  readonly id: string;
  readonly origin: ImportOrigin;
  readonly path: string;
  readonly format: ImportFormat;
  readonly title: string;
  readonly preview: string;
  readonly bytes: number;
  /** 预计可导入的条目数：原生格式看 INDEX 行数，markdown 恒为 1。 */
  readonly entries: number;
  readonly importable: boolean;
  readonly reason?: string;
  /** 被 `.import-ignore.json` 命中时标记；由扫描工具按记忆库根目录填入。 */
  readonly ignored?: boolean;
}

export interface ScanOptions {
  /** 默认 os.homedir()，测试可覆盖。 */
  readonly home?: string;
  /** 额外扫描的目录（绝对路径），须先通过 allowed_import_roots 白名单校验。 */
  readonly extraRoots?: readonly string[];
  /** 文件大小上限等资源策略来源。 */
  readonly config?: MemoryConfig;
  /** 当前正在使用的记忆库根目录；扫描时跳过它，避免把自己的库重新导入一遍。 */
  readonly selfRoot?: string;
}

/** 单个 markdown 文件小于这个字节数就当作空壳跳过。 */
const MIN_MARKDOWN_BYTES = 20;

/** 正文少于这么多字符视为没有可导入内容（中文一句话往往只有十几个字）。 */
const MIN_BODY_CHARS = 4;

/** Qoder 的 MEMORY.md 是索引，逐个文件才是内容，导入它会与具体文件重复。 */
const INDEX_ONLY_FILENAMES = new Set(['MEMORY.md', 'INDEX.md']);

/** 敏感规则与写入侧共用同一组，避免出现两套不一致的判定。 */
async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  }
  catch {
    return [];
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  }
  catch {
    return false;
  }
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  }
  catch {
    return 0;
  }
}

async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  }
  catch {
    return null;
  }
}

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}

/**
 * 记忆正文在 facts.md 里是「一行一条」，不能带换行；INDEX 的摘要列同样不允许换行。
 * 外部 markdown 是多行的，这里压成单行再写入。
 */
export function flatten(text: string): string {
  return text.replace(/\s*\r?\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

/**
 * 正文里不能出现保留序列：` ——` 是理由分隔符，`；tags:` 这类是字段分隔符。
 * 外部内容可能天然带有它们，这里改写成语义等价、但不触发解析的写法。
 *
 * 1.3.7：主题（key）与标签也必须走这里。之前只处理 value，
 * 一个标题为 `A | B` 或标签为 `AI, ML` 的外部文件会让整批导入在序列化时抛错。
 */
export function sanitizeFreeText(text: string): string {
  return flatten(text)
    .replace(/\]/g, '］')
    .replace(/ ——/g, ' —')
    .replace(/ \| /g, ' / ')
    .replace(/；(?=\s*(?:tags|event_at|observed_at|updated_at):)/g, '，');
}

/** 标签额外不允许含逗号（标签列用逗号分隔）。 */
function sanitizeTag(tag: string): string {
  return sanitizeFreeText(tag).replace(/,/g, '，').slice(0, 24);
}

function hasSecret(text: string): boolean {
  return containsSecret(text);
}

/**
 * 候选校验要求 3–6 个不重复标签。外部来源的标签往往不足 3 个，
 * 这里补齐来源与迁移标记，并按上限截断。
 */
export function normalizeTags(base: readonly string[], origin: ImportOrigin): readonly string[] {
  const out: string[] = [];
  for (const tag of [...base, origin, '外部导入', '记忆迁移']) {
    if (out.length >= 6)
      break;
    const trimmed = sanitizeTag(tag);
    if (trimmed !== '' && !out.includes(trimmed))
      out.push(trimmed);
  }
  return out;
}

/** 去掉 `--- ... ---` 包裹的 frontmatter，返回元数据与正文。 */
export function splitFrontmatter(text: string): {
  meta: Readonly<Record<string, string>>;
  body: string;
} {
  const normalized = text.replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(normalized);
  if (match === null)
    return { meta: {}, body: normalized };
  const meta: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (pair?.[1] !== undefined && pair[2] !== undefined)
      meta[pair[1]] = pair[2].trim();
  }
  return { meta, body: normalized.slice(match[0].length) };
}

/** 标题优先级：frontmatter.name → 首个 ATX 标题 → 文件名。 */
export function deriveTitle(meta: Readonly<Record<string, string>>, body: string, path: string): string {
  const fromMeta = meta['name']?.trim();
  if (fromMeta !== undefined && fromMeta !== '')
    return fromMeta;
  const heading = /^#{1,6}\s+(.+)$/m.exec(body);
  if (heading?.[1] !== undefined && heading[1].trim() !== '')
    return heading[1].trim();
  return basename(path, extname(path));
}

function stripLeadingHeading(body: string): string {
  return body.replace(/^\s*#{1,6}\s+.+?(\r?\n)+/, '').trim();
}

/**
 * 按来源提取真正的记忆正文。
 * WorkBuddy 的格式是「标题 + 版本头 + `## Memory Block` 段」，记忆只在该段里；
 * 其余来源统一去 frontmatter、去首个标题。
 */
export function extractBody(origin: ImportOrigin, text: string): string {
  if (origin === 'workbuddy') {
    const block = /##\s*Memory Block\s*\r?\n([\s\S]*?)(?=<!--|$)/.exec(text);
    return (block?.[1] ?? '').trim();
  }
  const { body } = splitFrontmatter(text);
  return stripLeadingHeading(body);
}

async function listCandidateDirs(home: string): Promise<{ origin: ImportOrigin; dir: string }[]> {
  const out: { origin: ImportOrigin; dir: string }[] = [
    { origin: 'dsh', dir: join(home, '.dsh', 'memory') },
    { origin: 'qoder', dir: join(home, '.qoder', 'memory') },
    { origin: 'qoder-cn', dir: join(home, '.qoder-cn', 'memory') },
    { origin: 'claude', dir: join(home, '.claude', 'memory') },
    { origin: 'workbuddy', dir: join(home, '.workbuddy', 'memory') },
  ];
  const projects: ReadonlyArray<readonly [ImportOrigin, string]> = [
    ['qoder', '.qoder'], ['qoder-cn', '.qoder-cn'], ['claude', '.claude'],
    ['workbuddy', '.workbuddy'],
  ];
  for (const [origin, base] of projects) {
    const projectsDir = join(home, base, 'projects');
    for (const name of (await safeReaddir(projectsDir)).sort()) {
      out.push({ origin, dir: join(projectsDir, name, 'memory') });
    }
  }
  return out;
}

async function scanNativeDir(origin: ImportOrigin, dir: string, maxBytes: number = Number.MAX_SAFE_INTEGER): Promise<ImportSource | null> {
  const indexPath = join(dir, 'INDEX.md');
  const indexText = await readTextOrNull(indexPath);
  if (indexText === null)
    return null;
  let entryCount = 0;
  let broken = false;
  const oversized = (await fileSize(indexPath)) > maxBytes
    || (await fileSize(join(dir, 'facts.md'))) > maxBytes;
  try {
    entryCount = parseIndexTable(indexText).length;
  }
  catch {
    broken = true;
  }
  const factsText = await readTextOrNull(join(dir, 'facts.md')) ?? '';
  const secret = hasSecret(indexText) || hasSecret(factsText);
  const importable = !broken && !secret && !oversized && entryCount > 0;
  const reason = broken
    ? 'INDEX.md 不符合 13 列契约，无法解析'
    : oversized
      ? `文件超过 ${maxBytes} 字节上限`
      : secret
        ? '内容疑似包含密钥，已拒绝导入'
        : entryCount === 0
          ? '索引为空'
          : undefined;
  return {
    id: `${origin}:${dir}`,
    origin,
    path: dir,
    format: 'dsh-index',
    title: `DSH 原生记忆库 · ${dir}`,
    preview: broken ? '（无法解析）' : `${entryCount} 条记忆，来源 ${origin}`,
    bytes: (await fileSize(indexPath)) + (await fileSize(join(dir, 'facts.md'))),
    entries: entryCount,
    importable,
    ...(reason === undefined ? {} : { reason }),
  };
}

async function scanMarkdownDir(origin: ImportOrigin, dir: string, maxBytes: number): Promise<ImportSource[]> {
  const out: ImportSource[] = [];
  for (const name of (await safeReaddir(dir)).sort()) {
    const lower = name.toLowerCase();
    if (!lower.endsWith('.md') || lower.endsWith('.bak'))
      continue;
    if (INDEX_ONLY_FILENAMES.has(name.toUpperCase()))
      continue;
    const path = join(dir, name);
    if (await isDirectory(path))
      continue;
    const bytes = await fileSize(path);
    if (bytes > maxBytes) {
      out.push({
        id: `${origin}:${path}`, origin, path, format: 'markdown',
        title: basename(name, '.md'), preview: '（文件过大，已跳过）', bytes, entries: 0,
        importable: false, reason: `文件超过 ${maxBytes} 字节上限`,
      });
      continue;
    }
    if (bytes < MIN_MARKDOWN_BYTES) {
      out.push({
        id: `${origin}:${path}`, origin, path, format: 'markdown',
        title: basename(name, '.md'), preview: '（空文件）', bytes, entries: 0,
        importable: false, reason: '文件太小，没有可导入内容',
      });
      continue;
    }
    const text = await readTextOrNull(path);
    if (text === null) {
      out.push({
        id: `${origin}:${path}`, origin, path, format: 'markdown',
        title: basename(name, '.md'), preview: '（无法读取）', bytes, entries: 0,
        importable: false, reason: '读取失败',
      });
      continue;
    }
    const { meta, body } = splitFrontmatter(text);
    const cleanBody = extractBody(origin, text);
    const secret = hasSecret(text);
    const empty = cleanBody.trim().length < MIN_BODY_CHARS;
    const importable = !secret && !empty;
    out.push({
      id: `${origin}:${path}`,
      origin,
      path,
      format: 'markdown',
      title: deriveTitle(meta, body, path),
      preview: clip(cleanBody.replace(/\[\[([^\]]+)\]\]/g, '$1'), 110),
      bytes,
      entries: importable ? 1 : 0,
      importable,
      ...(secret ? { reason: '内容疑似包含密钥，已拒绝导入' }
        : empty ? { reason: '正文为空' }
          : {}),
    });
  }
  return out;
}

/** 扫描本机所有已知记忆目录，返回可导入与不可导入的源（含原因）。 */
export async function scanImportSources(options: ScanOptions = {}): Promise<ImportSource[]> {
  const home = options.home ?? homedir();
  const config = resolveConfig(options.config ?? {});
  const maxBytes = config.max_scan_file_bytes;
  // 当前正在用的记忆库不是「外部源」：扫到它等于把自己重新导入一遍，
  // 会改写值里的 ` | `、覆盖理由、堆高标签，每天自动导入都会再改一次。
  // 自身识别按真实路径 + Windows 大小写不敏感比较（junction/大小写变体不能骗过自检）。
  const rawSelfRoot = options.selfRoot;
  const selfRoot = rawSelfRoot === undefined
    ? null
    : await realpath(resolve(rawSelfRoot)).catch(() => resolve(rawSelfRoot));
  const normalizePath = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);
  const selfKey = selfRoot === null ? null : normalizePath(selfRoot);
  const isSelf = async (dir: string): Promise<boolean> => {
    if (selfKey === null)
      return false;
    const real = await realpath(resolve(dir)).catch(() => resolve(dir));
    return normalizePath(real) === selfKey;
  };
  const sources: ImportSource[] = [];
  for (const { origin, dir } of await listCandidateDirs(home)) {
    if (await isSelf(dir) || !(await isDirectory(dir)))
      continue;
    const native = await scanNativeDir(origin, dir, maxBytes);
    if (native !== null) {
      sources.push(native);
      continue;
    }
    sources.push(...await scanMarkdownDir(origin, dir, maxBytes));
  }
  for (const dir of options.extraRoots ?? []) {
    if (await isSelf(dir) || !(await isDirectory(dir)))
      continue;
    const native = await scanNativeDir('dsh', dir, maxBytes);
    if (native !== null) {
      sources.push({ ...native, id: `extra:${dir}` });
      continue;
    }
    sources.push(...(await scanMarkdownDir('dsh', dir, maxBytes)).map(source => ({ ...source, id: `extra:${source.path}` })));
  }
  return sources;
}

/**
 * 扫描与写入之间文件可能已被替换（TOCTOU）。这里在真正读取内容时重新校验
 * 大小、密钥与字段长度；任何一项不符就整源拒绝，而不是沿用扫描时的结论。
 */
function assertFreshText(text: string, config: MemoryConfig, label: string): void {
  if (Buffer.byteLength(text, 'utf8') > config.max_scan_file_bytes)
    throw new RangeError(`${label} 超过大小上限`);
  if (hasSecret(text))
    throw new TypeError(`${label} 内容疑似包含密钥，已拒绝导入`);
}

/** 把 markdown 源转成一条记忆候选。 */
async function markdownCandidates(source: ImportSource, config: MemoryConfig): Promise<Candidate[]> {
  const text = await readTextOrNull(source.path);
  if (text === null)
    return [];
  assertFreshText(text, config, source.path);
  const { meta } = splitFrontmatter(text);
  const cleanBody = extractBody(source.origin, text);
  const description = meta['description']?.trim();
  const value = truncateToTokens(sanitizeFreeText(description !== undefined && description !== '' ? `${description} ${cleanBody}` : cleanBody), config.deep_read_tokens);
  if (value === '' || sanitizeFreeText(source.title) === '')
    return [];
  const confidence: Confidence = '中';
  const candidate = {
    key: sanitizeFreeText(source.title),
    value,
    reason: `从 ${source.origin} 导入（${source.path}）`,
    tags: normalizeTags([], source.origin),
    confidence,
    pin: false,
    event_at: null,
  };
  assertFieldLengths(candidate, config.max_field_chars);
  return [candidate];
}

/** 把 DSH 原生源逐条转成候选，保留主题、标签、置信度与置顶状态。 */
async function nativeCandidates(source: ImportSource, config: MemoryConfig): Promise<Candidate[]> {
  const indexPath = join(source.path, 'INDEX.md');
  const factsPath = join(source.path, 'facts.md');
  const indexText = await readTextOrNull(indexPath);
  if (indexText === null)
    return [];
  assertFreshText(indexText, config, indexPath);
  let entries: readonly IndexEntry[];
  try {
    entries = parseIndexTable(indexText);
  }
  catch {
    return [];
  }
  const factsText = await readTextOrNull(factsPath);
  if (factsText !== null)
    assertFreshText(factsText, config, factsPath);
  const bodies: readonly BodyLine[] = factsText === null ? [] : parseBodyDocument(factsText);
  const byId = new Map<string, BodyLine>(bodies.map(body => [body.id, body] as const));
  const out: Candidate[] = [];
  for (const entry of entries) {
    const body = byId.get(entry.id);
    const value = truncateToTokens(sanitizeFreeText(body?.value ?? entry.summary), config.deep_read_tokens);
    if (value === '' || sanitizeFreeText(entry.topic) === '')
      continue;
    const candidate = {
      key: sanitizeFreeText(entry.topic),
      value,
      reason: `从 ${source.origin} 原生记忆库导入（${indexPath}）`,
      tags: normalizeTags(entry.tags, source.origin),
      confidence: entry.confidence,
      pin: entry.pin,
      event_at: null,
    };
    assertFieldLengths(candidate, config.max_field_chars);
    out.push(candidate);
  }
  return out;
}

/** 读取一个源并展开成候选；不可导入的源返回空数组。 */
export async function candidatesFromSource(source: ImportSource, config: MemoryConfig): Promise<Candidate[]> {
  if (!source.importable)
    return [];
  return source.format === 'dsh-index'
    ? nativeCandidates(source, config)
    : markdownCandidates(source, config);
}
