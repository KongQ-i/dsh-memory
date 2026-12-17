/**
 * 每日自动导入。
 *
 * 新用户装上插件后，本机其他 AI 工具（Qoder / Claude / WorkBuddy）里可能已经
 * 积累了关于他的画像。这里在插件启动时做一次静默收拢，**每个自然日最多一次**：
 *
 *   - 今天已经跑过 → 什么都不做
 *   - 否则扫描并批量导入，条数不限（走导入路径的配额绕过）
 *
 * 已有记忆不会被清空或覆盖：同主题同内容判为 duplicate，只新增新出现的内容。
 * 失败不会影响插件启动：调用方 fire-and-forget 并吞掉异常。
 */
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import { writeFileAtomic } from '../storage/atomic.ts';
import { withNamedLock } from '../storage/lock.ts';
import { applyImportSources } from '../import/apply.ts';

/** 标记文件：记录最近一次自动导入的自然日与统计。 */
export const AUTO_IMPORT_MARKER = '.auto-import.json';

export interface AutoImportMarker {
  /** 最近一次执行的本地自然日（YYYY-MM-DD，按 display_timezone）。 */
  readonly lastRunDay: string;
  /** 最近一次尝试的本地自然日（失败也算尝试，不改变 lastRunDay 的完成语义）。 */
  readonly lastAttemptDay?: string;
  /** 最近一次尝试是否完整成功。 */
  readonly ok?: boolean;
  /** 最近一次尝试失败/被拒的条数。 */
  readonly failed?: number;
  readonly attemptedAt: string;
  readonly scanned: number;
  readonly imported: number;
  readonly duplicate: number;
}

export interface AutoImportOutcome {
  readonly ran: boolean;
  readonly imported: number;
  readonly scanned: number;
  /** 本次是否已完整成功并写入今日完成标记；失败时保留今日可重试语义。 */
  readonly marked?: boolean;
  readonly failed?: number;
  readonly reason?: string;
}

/** 按配置时区取本地自然日，用作「今天是否已经跑过」的键。 */
export function dayKey(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date);
}

async function readMarker(root: string): Promise<AutoImportMarker | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, AUTO_IMPORT_MARKER), 'utf8'));
    if (typeof parsed !== 'object' || parsed === null)
      return null;
    const value = parsed as Record<string, unknown>;
    if (typeof value.lastRunDay !== 'string')
      return null;
    return {
      lastRunDay: value.lastRunDay,
      ...(typeof value.lastAttemptDay === 'string' ? { lastAttemptDay: value.lastAttemptDay } : {}),
      ...(typeof value.ok === 'boolean' ? { ok: value.ok } : {}),
      ...(typeof value.failed === 'number' ? { failed: value.failed } : {}),
      attemptedAt: typeof value.attemptedAt === 'string' ? value.attemptedAt : '',
      scanned: typeof value.scanned === 'number' ? value.scanned : 0,
      imported: typeof value.imported === 'number' ? value.imported : 0,
      duplicate: typeof value.duplicate === 'number' ? value.duplicate : 0,
    };
  }
  catch {
    // 没有标记、旧格式或缺字段都按「今天还没跑过」处理。
    return null;
  }
}

async function writeMarker(root: string, payload: AutoImportMarker): Promise<void> {
  try {
    await mkdir(root, { recursive: true });
    await writeFileAtomic(join(root, AUTO_IMPORT_MARKER), `${JSON.stringify(payload, null, 2)}\n`);
  }
  catch {
    // 标记写失败只会导致下次再尝试一次（导入按 key 跳过已有条目，幂等），不影响已完成的导入。
    console.warn('[dsh-memory] 自动导入完成标记写入失败，下次启动会重试');
  }
}

export async function autoImportOnFirstRun(
  root: string,
  config?: MemoryConfig,
  /** 扫描起点，默认 os.homedir()；测试可覆盖。 */
  scanHome?: string,
  /** 当前时间，默认 now；测试可覆盖。 */
  now: Date = new Date(),
  /** 宿主卸载时中止抢锁等待（插件已卸载不应继续后台重试）。 */
  gate?: { readonly shouldStop?: () => boolean },
): Promise<AutoImportOutcome> {
  const resolved = resolveConfig(config ?? {});
  const today = dayKey(now, resolved.display_timezone);
  await mkdir(root, { recursive: true });
  return withNamedLock(root, 'auto-import', resolved, now.toISOString(), async () => {
    // 判重放在互斥域内：第二个并发的启动拿到锁后会重新读到今日已完成的标记并跳过。
    const marker = await readMarker(root);
    if (marker !== null && marker.lastRunDay === today) {
      return { ran: false, imported: 0, scanned: 0, reason: 'already-ran-today' };
    }
    const result = await applyImportSources({
      root,
      config: resolved,
      ...(scanHome === undefined ? {} : { scanHome }),
    });
    // 只有本次完整成功（没有任何源/候选失败、没有被拒入队）才写今日完成标记。
    // 失败则只留 attempt 记录，保留 lastRunDay 旧值，今日再次启动仍会重试。
    const complete = result.failed.length === 0 && result.rejected === 0;
    const attempted: AutoImportMarker = {
      lastRunDay: complete ? today : (marker?.lastRunDay ?? ''),
      lastAttemptDay: today,
      ok: complete,
      failed: result.failed.length,
      attemptedAt: now.toISOString(),
      scanned: result.scanned,
      imported: result.imported,
      duplicate: result.duplicate,
    };
    await writeMarker(root, attempted);
    return {
      ran: true, imported: result.imported, scanned: result.scanned,
      marked: complete, failed: result.failed.length,
    };
  }, {
    waitMs: 30_000, retryMs: 50,
    ...(gate?.shouldStop === undefined ? {} : { shouldStop: gate.shouldStop }),
  });
}
