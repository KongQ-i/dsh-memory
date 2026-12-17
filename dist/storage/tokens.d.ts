import type { TokenCodec } from '../adapters/ports.js';
export declare function countTokens(text: string): number;
export declare function truncateToTokens(text: string, maxTokens: number): string;
export declare function createTokenCodec(): TokenCodec;
