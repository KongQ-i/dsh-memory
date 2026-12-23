import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { MemoryConfig } from '../config.js';
/** 旧导出保留给既有回归（5 条默认/20 上限）；新工具实现使用按档位的渐进预算。 */
export declare function normalizeRecallLimit(limit: unknown): number;
export declare function createMemoryTools(root: string, config?: MemoryConfig): readonly ToolDefinition[];
