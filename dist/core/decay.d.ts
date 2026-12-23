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
 * 显式保留期分类。
 *
 * 2.6.0 起易失型不再对标签做子串命中（`记忆迁移`/`外部导入` 曾因含“迁移”被误判成易失型，
 * 90 天变 45 天）。规则：
 *   1. 易失型只认规范化后的精确标签（EPHEMERAL_TAGS）或显式类别标签
 *      （`retention:ephemeral`、`类别:临时` 等，分隔符 `:` `：` `=` `/` 均可，大小写/全半角归一）；
 *   2. 偏好/长期只认精确标签、显式类别标签，或类别词位于标签开头/结尾的派生标签
 *      （如 `设计偏好`、`规则意识`），`非偏好`/`不规则` 这类紧邻否定的不算；
 *   3. 来源/元信息标签与其余标签一律归 normal；现有条目无需迁移，读取时即时重算。
 */
export declare function normalizeRetentionTag(value: unknown): string;
/** 长期有效：习惯、约定、口径类（精确标签）。 */
export declare const PREFERENCE_TAGS: readonly string[];
/** 一次性事件：装了什么、发了哪个版本、临时测试等（精确标签）。 */
export declare const EPHEMERAL_TAGS: readonly string[];
/** 来源/元信息标签：显式归普通保留（列出来便于审计与只读统计，不参与任何子串匹配）。 */
export declare const NEUTRAL_SOURCE_TAGS: readonly string[];
/**
 * 显式类别标签（`retention:preference` 等）解析为保留期类别；不是显式类别标签时返回 null。
 */
export declare function explicitCategoryTag(value: unknown): RetentionClass | null;
/**
 * 按条目已有字段（pin / tags）判定保留期类型；不新增存储列。
 *
 * 判定顺序：置顶 > 显式类别标签 > 偏好/长期标签 > 易失精确标签 > 普通。
 * 同时命中偏好与易失时按「更该留下」处理——偏好被误判成事件（早早删掉）的代价更高。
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
