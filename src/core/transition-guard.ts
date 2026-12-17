import { DEFAULT_CONFIG, resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry, StateTransition } from '../contracts.ts';

export type TransitionAuthorization = {
  readonly allowed: true;
} | {
  readonly allowed: false;
  readonly reason: string;
};

export interface TransitionGuard {
  authorize(entries: readonly IndexEntry[], transitions: readonly StateTransition[]): {
    readonly fade: TransitionAuthorization;
    readonly trash: TransitionAuthorization;
  };
}

export function createTransitionGuard(input: MemoryConfig = DEFAULT_CONFIG): TransitionGuard {
  const config = resolveConfig(input);
  return {
    authorize(entries, transitions) {
      const hotRows = entries.filter(entry => entry.zone === 'hot').length;
      const fadedRows = entries.filter(entry => entry.zone === 'faded').length;
      const demoted = new Set(transitions
        .filter(change => change.kind === 'fade' || change.kind === 'crowded')
        .map(change => change.id));
      const trashed = new Set(transitions.filter(change => change.kind === 'trash').map(change => change.id));
      const fadeLimit = Math.max(config.fuse_ratio * hotRows, config.fade_fuse_floor);
      const trashLimit = Math.min(config.fuse_ratio * fadedRows, config.trash_fuse_cap);
      return {
        fade: demoted.size > fadeLimit ? { allowed: false, reason: 'fuse-fade' } : { allowed: true },
        trash: trashed.size > trashLimit ? { allowed: false, reason: 'fuse-trash' } : { allowed: true },
      };
    },
  };
}

export function guardTransitions(
  entries: readonly IndexEntry[],
  transitions: readonly StateTransition[],
  guard: TransitionGuard,
): { readonly transitions: readonly StateTransition[]; readonly warning: string | null } {
  const destructive = transitions.filter(change => change.kind === 'fade' || change.kind === 'crowded' || change.kind === 'trash');
  if (destructive.length === 0)
    return { transitions, warning: null };
  const authorization = guard.authorize(entries, destructive);
  const accepted = transitions.filter(change => {
    if (change.kind === 'fade' || change.kind === 'crowded')
      return authorization.fade.allowed;
    if (change.kind === 'trash')
      return authorization.trash.allowed;
    return true;
  });
  const warnings = [authorization.fade, authorization.trash].flatMap(result => result.allowed ? [] : [result.reason]);
  return { transitions: accepted, warning: warnings.length > 0 ? warnings.join('; ') : null };
}
