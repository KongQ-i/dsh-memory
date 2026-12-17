import type { MemoryConfig } from '../config.js';
import type { IndexEntry, UtcInstant } from '../contracts.js';
export type RetentionClass = 'sticky' | 'preference' | 'normal' | 'ephemeral';
/**
 * 保留期分级：同一套衰减公式，按记忆类型给不同的半衰期倍率。
 *
 * 依据是 mcp-memory-service 的 retention_periods——单一半衰期会让「用户偏好」
 * 和「今天装了什么包」同寿命，而实测库里前者该常驻、后者该快点走。
 * 判定只用条目已有字段（pin / tags），不新增 INDEX 列，老库无需迁移：
 * 没命中词表的一律 normal。
 */
export declare const RETENTION_MULTIPLIERS: Readonly<Record<RetentionClass, number>>;
/**
 * 按条目已有字段（pin / tags）判定保留期类型；不新增存储列。
 *
 * 判定顺序：置顶 > 偏好 > 事件 > 普通。
 * 同时命中两类词时按「更该留下」处理——偏好类误判成事件（早早删掉）的代价更高。
 */
export declare function classifyRetention(entry: IndexEntry): RetentionClass;
/** 该条目的半衰期倍率（sticky 4 / preference 2.5 / normal 1 / ephemeral 0.5）。 */
export declare function retentionMultiplier(entry: IndexEntry): number;
export interface DecayPolicy {
    evaluate(entry: IndexEntry, now: UtcInstant): {
        readonly strength: number;
        readonly effectiveAgeHours: number;
        /** lastReinforcedAt 晚于 now（时钟回拨 / 外部导入 / 命中晚于采样）时为 true，强度按 0 龄计算。 */
        readonly clamped: boolean;
    };
}
export declare function createDecayPolicy(config?: MemoryConfig): DecayPolicy;
