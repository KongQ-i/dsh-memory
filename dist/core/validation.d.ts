import type { Candidate } from '../contracts.js';
/** 自由文本单字段上限，防止单条记忆撑爆 INDEX.md / facts.md。 */
export declare const MAX_FIELD_CHARS = 4000;
/**
 * 单条候选是否一定能落盘。所有写入路径（memory_remember、导入、pending 重放、inbox）
 * 都必须过这一关：storage 层不信任调用方，坏候选永远进不了 pending.md。
 */
export declare function assertCandidateWritable(candidate: unknown): Candidate;
/** 不抛错版本：给归档用，坏行需要被隔离而不是让整轮归档失败。 */
export declare function isCandidateWritable(candidate: unknown): boolean;
export declare function validatePathSegment(value: string): string;
export declare function validateRelativePath(value: string): string;
export declare function isValidEventDate(value: unknown): value is string | null;
export declare function parseCandidates(input: unknown): readonly Candidate[];
