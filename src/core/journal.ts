import { createHash } from 'node:crypto';
import type { UtcInstant } from '../contracts.ts';
import { epochMillis } from './time.ts';
import { validatePathSegment, validateRelativePath } from './validation.ts';

export interface JournalOperation {
  readonly sequence: number;
  readonly phase: 'body' | 'index' | 'pending' | 'report';
  readonly target: string;
  readonly beforeHash: string | null;
  readonly afterHash: string | null;
  readonly payload: string | null;
}

export interface PreparedTransaction {
  readonly runId: string;
  readonly hour: UtcInstant;
  readonly archiveVersion: string;
  readonly operations: readonly JournalOperation[];
}

export type ReplayDecision =
  | { readonly kind: 'skip' }
  | { readonly kind: 'apply'; readonly operation: JournalOperation }
  | { readonly kind: 'reconcile'; readonly target: string };

export function hashContent(content: string | null): string | null {
  return content === null ? null : createHash('sha256').update(content, 'utf8').digest('hex');
}

export function transactionFileStem(hour: UtcInstant, archiveVersion: string): string {
  epochMillis(hour);
  validatePathSegment(archiveVersion);
  return encodeURIComponent(`${hour}#${archiveVersion}`);
}

export function decideReplay(operation: JournalOperation, currentContent: string | null): ReplayDecision {
  validateRelativePath(operation.target);
  if (hashContent(operation.payload) !== operation.afterHash) {
    throw new Error('事务 payload 校验失败');
  }
  const currentHash = hashContent(currentContent);
  if (currentHash === operation.afterHash) return { kind: 'skip' };
  if (currentHash === operation.beforeHash) return { kind: 'apply', operation };
  return { kind: 'reconcile', target: operation.target };
}

export function decideFinalization(
  committed: boolean,
  hour: UtcInstant,
  cursorHour: UtcInstant | null,
): 'replay' | 'advance-cursor' | 'complete' {
  const target = epochMillis(hour);
  const current = cursorHour === null ? null : epochMillis(cursorHour);
  if (!committed) return 'replay';
  // .done 与 cursor 之间可能崩溃；不能因提交标记存在就丢弃恢复信息。
  return current === null || current < target ? 'advance-cursor' : 'complete';
}
