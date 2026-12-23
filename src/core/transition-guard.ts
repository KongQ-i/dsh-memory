import { DEFAULT_CONFIG, resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry, StateTransition } from '../contracts.ts';

export type TransitionAuthorization = {
  readonly allowed: true;
} | {
  readonly allowed: false;
  readonly reason: string;
};

/** 单轮熔断上限：移冷/降级与自然删除分开计算，均至少放行 1 条，避免小库永久停摆。 */
export interface FuseLimits {
  readonly fade: number;
  readonly trash: number;
}

/** 某一类熔断的裁剪量：拟处理、本轮实际放行、顺延下轮。 */
export interface FuseTrim {
  readonly limit: number;
  readonly proposed: number;
  readonly applied: number;
  readonly deferred: number;
}

export interface GuardedTransitions {
  readonly transitions: readonly StateTransition[];
  /** 被裁剪时含 `fuse-fade` / `fuse-trash` 与拟/实/顺延数量；未裁剪为 null。 */
  readonly warning: string | null;
  readonly trimmed: {
    readonly fade: FuseTrim | null;
    readonly trash: FuseTrim | null;
  };
}

export interface TransitionGuard {
  authorize(entries: readonly IndexEntry[], transitions: readonly StateTransition[]): {
    readonly fade: TransitionAuthorization;
    readonly trash: TransitionAuthorization;
  };
  /** 本轮允许的移冷/降级与自然删除上限（按当前条目数计算）。缺省时退回整批允许/否决。 */
  limits?(entries: readonly IndexEntry[]): FuseLimits;
}

/**
 * 单轮熔断额度。
 *
 * - 移冷/降级：`max(1, floor(max(fuse_ratio × 热区数, fade_fuse_floor)))`
 * - 自然删除：`max(1, floor(min(fuse_ratio × 冷区数, trash_fuse_cap)))`
 *
 * 超额的候选不再整批否决，而是按稳定顺序留到下轮继续（见 guardTransitions）。
 */
export function fuseLimits(entries: readonly IndexEntry[], config: MemoryConfig): FuseLimits {
  const hotRows = entries.filter(entry => entry.zone === 'hot').length;
  const fadedRows = entries.filter(entry => entry.zone === 'faded').length;
  const fadeRaw = Math.max(config.fuse_ratio * hotRows, config.fade_fuse_floor);
  const trashRaw = Math.min(config.fuse_ratio * fadedRows, config.trash_fuse_cap);
  return {
    fade: Math.max(1, Math.floor(fadeRaw)),
    trash: Math.max(1, Math.floor(trashRaw)),
  };
}

export function createTransitionGuard(input: MemoryConfig = DEFAULT_CONFIG): TransitionGuard {
  const config = resolveConfig(input);
  return {
    limits(entries) {
      return fuseLimits(entries, config);
    },
    authorize(entries, transitions) {
      const limits = fuseLimits(entries, config);
      const demoted = new Set(transitions
        .filter(change => change.kind === 'fade' || change.kind === 'crowded')
        .map(change => change.id));
      const trashed = new Set(transitions.filter(change => change.kind === 'trash').map(change => change.id));
      return {
        fade: demoted.size > limits.fade ? { allowed: false, reason: 'fuse-fade' } : { allowed: true },
        trash: trashed.size > limits.trash ? { allowed: false, reason: 'fuse-trash' } : { allowed: true },
      };
    },
  };
}

function trimInfo(limit: number, proposed: number, applied: number): FuseTrim | null {
  if (proposed === 0)
    return null;
  return { limit, proposed, applied, deferred: proposed - applied };
}

/**
 * 按额度部分执行破坏性流转。
 *
 * 非破坏性流转（标候选、清候选、复活、置顶回热）原样放行；移冷/降级与自然删除各自
 * 按候选顺序放行到上限，超出部分顺延（调用方下一轮重新评估）。warning 给出可核对数量。
 */
export function guardTransitions(
  entries: readonly IndexEntry[],
  transitions: readonly StateTransition[],
  guard: TransitionGuard,
): GuardedTransitions {
  const destructive = transitions.filter(change =>
    change.kind === 'fade' || change.kind === 'crowded' || change.kind === 'trash');
  if (destructive.length === 0) {
    return { transitions, warning: null, trimmed: { fade: null, trash: null } };
  }
  const fadeProposed = destructive.filter(change => change.kind === 'fade' || change.kind === 'crowded').length;
  const trashProposed = destructive.filter(change => change.kind === 'trash').length;
  let fadeAllow: number;
  let trashAllow: number;
  const legacyWarnings: string[] = [];
  let legacyDeniedFade = false;
  let legacyDeniedTrash = false;
  if (typeof guard.limits === 'function') {
    const limits = guard.limits(entries);
    fadeAllow = Math.max(0, Math.floor(limits.fade));
    trashAllow = Math.max(0, Math.floor(limits.trash));
  }
  else {
    // 自定义 guard 只实现整批 authorize：保持旧的全有或全无语义（告警也保持旧文案）。
    const authorization = guard.authorize(entries, destructive);
    fadeAllow = authorization.fade.allowed ? fadeProposed : 0;
    trashAllow = authorization.trash.allowed ? trashProposed : 0;
    if (!authorization.fade.allowed) {
      legacyDeniedFade = true;
      legacyWarnings.push(authorization.fade.reason);
    }
    if (!authorization.trash.allowed) {
      legacyDeniedTrash = true;
      legacyWarnings.push(authorization.trash.reason);
    }
  }
  let fadeApplied = 0;
  let trashApplied = 0;
  const accepted: StateTransition[] = [];
  for (const change of transitions) {
    if (change.kind === 'fade' || change.kind === 'crowded') {
      if (fadeApplied < fadeAllow) {
        accepted.push(change);
        fadeApplied += 1;
      }
      continue;
    }
    if (change.kind === 'trash') {
      if (trashApplied < trashAllow) {
        accepted.push(change);
        trashApplied += 1;
      }
      continue;
    }
    accepted.push(change);
  }
  const fadeDeferred = fadeProposed - fadeApplied;
  const trashDeferred = trashProposed - trashApplied;
  const warnings = [...legacyWarnings];
  if (!legacyDeniedFade && fadeDeferred > 0)
    warnings.push(`fuse-fade 拟${fadeProposed} 实${fadeApplied} 顺延${fadeDeferred}`);
  if (!legacyDeniedTrash && trashDeferred > 0)
    warnings.push(`fuse-trash 拟${trashProposed} 实${trashApplied} 顺延${trashDeferred}`);
  return {
    transitions: accepted,
    warning: warnings.length > 0 ? warnings.join('; ') : null,
    trimmed: {
      fade: trimInfo(fadeAllow, fadeProposed, fadeApplied),
      trash: trimInfo(trashAllow, trashProposed, trashApplied),
    },
  };
}
