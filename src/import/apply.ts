/**
 * 外部记忆的一键导入。
 *
 * 与 `memory_remember` 的区别：用户主动导入不受「模型自动记忆」的频控约束。
 * 一次扫描到的全部候选会合并成**一次批量准入**提交（同一次锁、同一次事务），
 * 并把每小时/单批上限放大到安全整数上限，因此不会有一部分条目掉进 pending。
 * 去重、分类、事务、锁、容量与移冷逻辑完全复用既有实现。
 *
 * `.import-ignore.json` 里的黑名单在这里生效：命中的源整源跳过，命中的主题跳过该条。
 *
 * 抽成独立函数而不是写在工具里，是为了能用临时 home 做端到端测试。
 */
import { mkdir } from 'node:fs/promises';
import type { Candidate } from '../contracts.ts';
import type { MemoryConfig } from '../config.ts';
import { resolveConfig } from '../config.ts';
import { parseCandidates } from '../core/validation.ts';
import { assertAllowedExtraRoots } from '../security/policy.ts';
import { importCandidatesBatch } from '../storage/import-batch.ts';
import { isIgnoredSource, isIgnoredTopic, readImportIgnore } from './ignore.ts';
import type { ImportSource } from './sources.ts';
import { candidatesFromSource, scanImportSources } from './sources.ts';

export interface ImportApplyOptions {
  /** 目标记忆库根目录（`.import-ignore.json` 也从这里读）。 */
  readonly root: string;
  readonly config: MemoryConfig;
  /** 只导入这些源 id；省略表示全部可导入源。 */
  readonly ids?: readonly string[];
  readonly dryRun?: boolean;
  readonly extraRoots?: readonly string[];
  /** 扫描起点，默认 os.homedir()；测试可覆盖。 */
  readonly scanHome?: string;
}

export interface ImportApplyResult {
  readonly scanned: number;
  readonly selected: number;
  readonly candidates: number;
  readonly imported: number;
  readonly duplicate: number;
  readonly deferred: number;
  /** 待重试队列已满而被拒绝入队的条数（未写入、旧队列保留）。 */
  readonly rejected: number;
  /** 因主题已存在而跳过、绝不覆盖的条数。 */
  readonly conflicted: number;
  readonly skipped: number;
  /** 被 `.import-ignore.json` 整源排除的数量。 */
  readonly ignoredSources: number;
  /** 被 `.import-ignore.json` 按主题排除的候选数量。 */
  readonly ignoredCandidates: number;
  readonly dryRun: boolean;
  readonly quotaBypassed: boolean;
  readonly failed: readonly {
    readonly id: string;
    readonly reason: string;
  }[];
}

/** 把频控上限放大到安全整数上限，其余配置保持不变。 */
export function unlimitedImportConfig(config: MemoryConfig): MemoryConfig {
  return resolveConfig({
    ...config,
    new_per_hour: Number.MAX_SAFE_INTEGER,
    new_per_day: Number.MAX_SAFE_INTEGER,
    batch_update: Number.MAX_SAFE_INTEGER,
    batch_total: Number.MAX_SAFE_INTEGER,
  });
}

export async function applyImportSources(options: ImportApplyOptions): Promise<ImportApplyResult> {
  const importConfig = unlimitedImportConfig(options.config);
  const ignore = await readImportIgnore(options.root);
  const wanted = options.ids === undefined ? null : new Set(options.ids);
  // 额外根目录必须来自用户配置的白名单，模型参数不能自行扩展读取范围。
  const extraRoots = assertAllowedExtraRoots(options.extraRoots ?? [], importConfig);
  const sources = await scanImportSources({
    config: importConfig,
    selfRoot: options.root,
    ...(options.scanHome === undefined ? {} : { home: options.scanHome }),
    ...(extraRoots.length === 0 ? {} : { extraRoots }),
  });
  const pool = wanted === null
    ? sources.filter(source => source.importable)
    : sources.filter(source => wanted.has(source.id));
  const selected: ImportSource[] = [];
  let ignoredSources = 0;
  for (const source of pool) {
    if (isIgnoredSource(source.id, ignore)) {
      ignoredSources += 1;
      continue;
    }
    selected.push(source);
  }
  const collected: { candidate: Candidate; sourceId: string }[] = [];
  let skipped = 0;
  let ignoredCandidates = 0;
  let conflicted = 0;
  const failed: { id: string; reason: string }[] = [];
  for (const source of selected) {
    let items: Candidate[];
    try {
      items = await candidatesFromSource(source, importConfig);
    }
    catch (error) {
      failed.push({ id: source.id, reason: error instanceof Error ? error.message : '读取失败' });
      continue;
    }
    if (items.length === 0) {
      skipped += 1;
      continue;
    }
    for (const item of items) {
      if (isIgnoredTopic(item.key, ignore)) {
        ignoredCandidates += 1;
        continue;
      }
      try {
        const candidate = parseCandidates({ candidates: [item] })[0];
        if (candidate === undefined) {
          failed.push({ id: source.id, reason: '候选未通过校验' });
          continue;
        }
        collected.push({ candidate, sourceId: source.id });
      }
      catch (error) {
        failed.push({
          id: source.id,
          reason: `候选未通过校验：${error instanceof Error ? error.message : '未知'}`,
        });
      }
    }
  }
  const base = {
    scanned: sources.length,
    selected: selected.length,
    candidates: collected.length,
    skipped,
    ignoredSources,
    ignoredCandidates,
    dryRun: options.dryRun === true,
    quotaBypassed: true,
    rejected: 0,
    failed,
  };
  if (options.dryRun === true) {
    // dry_run 不写盘；candidates 已经是"将要写入"的条数，imported 必须为 0。
    return { ...base, imported: 0, duplicate: 0, deferred: 0, conflicted: 0 };
  }
  if (collected.length === 0) {
    return { ...base, imported: 0, duplicate: 0, deferred: 0, conflicted: 0 };
  }
  await mkdir(options.root, { recursive: true });
  // 分块提交：一条坏候选最多毁掉自己那一块，不会让整批（含所有正常条目）归零。
  const CHUNK = 50;
  let imported = 0;
  let duplicate = 0;
  let deferred = 0;
  let rejected = 0;
  for (let start = 0; start < collected.length; start += CHUNK) {
    const chunk = collected.slice(start, start + CHUNK);
    try {
      const outcome = await importCandidatesBatch(options.root, chunk.map(item => item.candidate), {
        now: new Date().toISOString(),
        runId: `import-${Date.now().toString(36)}-${Math.floor(start / CHUNK)}`,
        config: importConfig,
      });
      imported += outcome.created;
      duplicate += outcome.duplicated;
      deferred += outcome.deferred;
      rejected += outcome.rejected;
      conflicted += outcome.conflicted;
      if (outcome.rejected > 0) {
        for (const item of chunk)
          failed.push({ id: item.sourceId, reason: '待重试队列已满，候选未入队' });
      }
    }
    catch (error) {
      const reason = error instanceof Error ? error.message : '批量写入失败';
      for (const item of chunk)
        failed.push({ id: item.sourceId, reason: `批量写入失败：${reason}` });
    }
  }
  // base.failed 是同一个数组引用，上面补入的 rejected 失败条目会自动带上。
  return { ...base, imported, duplicate, deferred, rejected, conflicted };
}
