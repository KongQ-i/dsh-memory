import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { MemoryConfig } from '../config.js';
/** `memory_recall` 的 limit 归一化：正整数生效（上限 20），其余一律回落默认 5。 */
export declare function normalizeRecallLimit(limit: unknown): number;
export declare function createMemoryTools(root: string, config?: MemoryConfig): readonly ToolDefinition[];
