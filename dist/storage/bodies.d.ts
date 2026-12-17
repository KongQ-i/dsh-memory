import type { BodyLine } from '../contracts.js';
export declare const BODY_FILES: readonly ['facts.md', 'faded.md'];
export interface BodyState {
    readonly bodyTexts: Record<string, string | null>;
    readonly bodies: readonly BodyLine[];
    readonly fileOf: Map<string, string>;
}
export declare function readBodyState(root: string): Promise<BodyState>;
/** 正文行数，用于 facts_max_lines / faded_max_lines 的准入保护。 */
export declare function countBodyLines(bodyTexts: Record<string, string | null>): {
    facts: number;
    faded: number;
};
