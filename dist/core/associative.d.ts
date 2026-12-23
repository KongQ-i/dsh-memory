import type { MemoryConfig } from '../config.js';
import type { IndexEntry, MatchKind, RecallResult, UtcInstant, Zone } from '../contracts.js';
import type { SemanticQueryFn } from './associative-semantic.js';
import type { DecayPolicy } from './decay.js';
import type { RecallHistoryItem, RecallTextQuery } from './ranking.js';
export { resetAssociativeSemanticBridge } from './associative-semantic.js';
export type { SemanticCandidateSignal, SemanticQueryFn, SemanticQuerySignal } from './associative-semantic.js';
export type InjectionTier = 'normal' | 'strong' | 'comprehensive' | 'safe';
export interface TierBudget {
    readonly rows: number;
    readonly tokens: number;
}
/**
 * 第一段自动注入档位：normal 3/800、strong 5/1200、comprehensive 8/2400；
 * safe 只在必保项超出当前档位但仍能放进安全顶时启用，仍受 8 行上限约束。
 * 最终硬顶 = `config.inject_max_tokens`（默认 3000）。
 */
export declare const ASSOCIATIVE_BUDGETS: Readonly<Record<InjectionTier, TierBudget>>;
/** 3000 只作最后安全阀；config.inject_max_tokens 的默认值就是它。 */
export declare const ASSOCIATIVE_HARD_CAP_TOKENS = 3000;
/**
 * 第二段工具渐进 + 弹性预算（供 tools 侧接线时共用同一组数值；本文件不实现工具）。
 * memory_recall：默认 3 条/800，标准 8 条/1500，弹性 12 条/2400；memory_read_entry：
 * 默认 1200，标准 4800，弹性 9600（均为整条输出合计估算 Token）。
 */
export declare const TOOL_TOKEN_BUDGETS: Readonly<{
    recall: Readonly<{
        defaultRows: 3;
        defaultTokens: 800;
        standardRows: 8;
        standardTokens: 1500;
        elasticRows: 12;
        elasticTokens: 2400;
    }>;
    read: Readonly<{
        defaultTokens: 1200;
        standardTokens: 4800;
        elasticTokens: 9600;
    }>;
}>;
/** 估算辅助：与自动注入记账同一口径（storage/tokens.ts 的 countTokens）。 */
export declare function estimateMemoryTokens(text: string): number;
/** 溢出提示固定文案（harness 的注入块与测试共用）。N = 未展开的高置信条目数。 */
export declare function overflowHint(count: number): string;
export type RecallPurpose = 'identity' | 'agreement' | 'project' | 'experience' | 'history' | 'continuation' | 'knowledge';
export type SkipReason = 'empty' | 'greeting_or_smalltalk' | 'continuation_without_history' | 'pure_execution_command' | 'no_memory_need';
export interface RecallIntentDecision {
    readonly need: boolean;
    readonly purpose: RecallPurpose | 'none';
    /** 是否需要改用更宽的证据门（明确问历史/回忆）——冷区/衰减旧事只在这种情况下自动冒头。 */
    readonly explicitHistory: boolean;
    /** 当前句剥离填充后是否只是承接/指代（沿用 recall-core 的保守分层）。 */
    readonly continuation: boolean;
    /** 是否有明确的记忆/历史线索（不只是普通主题词）。 */
    readonly strong: boolean;
    readonly reason: string;
    readonly signals: readonly string[];
}
export interface RecallIntentInput {
    readonly current: readonly string[];
    readonly history?: readonly (string | RecallHistoryItem)[];
}
export type AssociativeConfidence = 'high' | 'medium' | 'low';
export interface AssociativeEvidence {
    /** selectRecall 给出的原始 score（时间因子已计入；仅语义候选为 0）。 */
    readonly deterministic: number;
    /** score 相对 recall_threshold 的倍数（续聊按历史有效权重折算；封顶 9.99）。 */
    readonly ratio: number;
    readonly match: MatchKind | null;
    /** 原始余弦相似度（0..1）；不可用或未命中为 null。 */
    readonly semantic: number | null;
    readonly pinned: boolean;
    readonly zone: Zone;
    readonly strength: number;
    readonly rep: number;
    readonly named: boolean;
    readonly distinctive: number;
    readonly lastReinforcedMs: number;
    readonly reason: string;
}
export interface AssociativeCandidate extends RecallResult {
    readonly clue: 'strong' | 'normal';
    readonly confidence: AssociativeConfidence;
    /** 语义信号是否实际参与了该候选的入选/提分。 */
    readonly semantic: boolean;
    readonly provenance: 'deterministic' | 'hybrid' | 'semantic';
    readonly priority: number;
    readonly evidence: AssociativeEvidence;
}
export interface GatedCandidate {
    readonly id: string;
    readonly confidence: AssociativeConfidence;
    readonly reason: string;
    readonly score: number;
    readonly semantic: number | null;
}
export interface DroppedCandidate {
    readonly id: string;
    readonly reason: 'duplicate-id' | 'duplicate' | 'superseded';
    readonly keptId: string;
}
export interface SemanticReport {
    readonly attempted: boolean;
    readonly available: boolean;
    readonly degraded?: string;
    readonly returned: number;
    readonly considered: number;
    readonly durationMs?: number;
}
export interface AssociativeSelection {
    readonly intent: RecallIntentDecision;
    readonly focusedQuery: string;
    readonly semantic: SemanticReport;
    /** 确定性候选按 selectRecall 原序（原分/原 match 不变），末尾追加语义独有候选。 */
    readonly matches: readonly AssociativeCandidate[];
    /** 高置信、已去重/处理新旧冲突、按优先级排序（第一段自动注入只从这里取）。 */
    readonly high: readonly AssociativeCandidate[];
    readonly gated: readonly GatedCandidate[];
    readonly dropped: readonly DroppedCandidate[];
    readonly mustKeepIds: readonly string[];
}
export interface SemanticThresholds {
    /** 低于它忽略语义信号。 */
    readonly floor: number;
    /** 边界确定性证据 + 语义佐证可升为高置信。 */
    readonly corroborate: number;
    /** 强语义佐证。 */
    readonly strong: number;
    /** 语义独有候选（仍需词面佐证 + 活跃高强度/置顶）的候选线。 */
    readonly anchor: number;
}
/** 余弦相似度校准阈值（按真实固定集 + bge-m3-int8 校准；均可用 options 覆盖）。 */
export declare const DEFAULT_SEMANTIC_THRESHOLDS: SemanticThresholds;
export interface AssociativeRecallOptions {
    /** 语义端口；传 null 或 semanticEnabled=false 可禁用；默认 defaultSemanticQuery（模块缺失自动降级）。 */
    readonly semantic?: SemanticQueryFn | null;
    readonly semanticEnabled?: boolean;
    readonly semanticTimeoutMs?: number;
    readonly semanticThresholds?: Partial<SemanticThresholds>;
    readonly signal?: AbortSignal;
    /** 允许测试注入时钟；默认 Date.now。 */
    readonly nowMs?: () => number;
}
export interface NormalizedAssociativeQuery {
    readonly current: readonly string[];
    readonly history: readonly RecallHistoryItem[];
}
/**
 * 目的判定 / 门控。只看当前真实用户文本与真实历史文本；纯确定性、无副作用。
 * 返回 need=false 时 harness 不检索、不注入，reason 即跳过原因码。
 */
export declare function classifyRecallIntent(input: RecallIntentInput): RecallIntentDecision;
/**
 * 有目的的短查询：只取当前问题；只有纯承接/指代才补上一轮最小主题。
 * 不拼接整段对话、不把多轮历史混进语义查询。
 */
export declare function buildAssociativeFocus(query: {
    readonly current: string | readonly string[];
    readonly history?: readonly (string | RecallHistoryItem)[];
}, intent: RecallIntentDecision, cap?: number): {
    readonly text: string;
    readonly source: 'current' | 'continuation';
};
/** 普通自动联想的 high 上限：常态/强档最多 5 条（综合/高风险请求放宽到 8）。 */
export declare const ASSOCIATIVE_HIGH_CAP = 5;
export declare const ASSOCIATIVE_HIGH_CAP_COMPREHENSIVE = 8;
/** 语义独有候选在自动联想中的上限（避免向量通道喧宾夺主）。 */
export declare const SEMANTIC_ONLY_HIGH_LIMIT = 2;
interface JudgeInput {
    readonly match: MatchKind | null;
    readonly ratio: number;
    readonly strength: number;
    readonly zone: Zone;
    readonly pinned: boolean;
    readonly named: boolean;
    readonly distinctive: number;
    readonly rep: number;
    readonly intent: RecallIntentDecision;
    readonly semantic: number | null;
    readonly thresholds: SemanticThresholds;
}
/**
 * 确定性候选的置信判定。
 * - high = 强关联、活跃、可自动浮现（第一段只注入 high）；
 * - medium = 合格但边缘/衰减/证据不足 → 不自动注入（可留给第二段工具深读）。
 */
export declare function judgeDeterministicConfidence(input: JudgeInput): {
    readonly confidence: AssociativeConfidence;
    readonly reason: string;
    readonly semanticUsed: boolean;
};
/**
 * 必保项判定（按 high 顺序）：用户点名/置顶、前排精确锚点、高强度核心偏好/规则/最新决定、
 * 续聊前排高强度候选。必保项先占预留，其余按边际价值/Token 成本补位。
 */
export declare function computeMustKeepIds(high: readonly AssociativeCandidate[], intent: RecallIntentDecision, _currentText?: string, nowMs?: number): string[];
/**
 * 本地混合同步选择（确定性 + 可选向量增强）。
 *
 * - 意图 need=false → 返回空选择（不跑确定性/向量路径）。
 * - 确定性资格/排序/分数完全来自 `selectRecall`（含 R1/R2 保守分层、R6 时间窗、MMR）。
 * - 语义通道只做增强：为确定性候选提供校准加权与边界升档；语义独有候选必须同时满足
 *   高相似（anchor）+ 活跃高强度/置顶 + 词面区分度佐证，且最多 SEMANTIC_ONLY_HIGH_LIMIT 条。
 * - 任何语义模块缺失/超时/异常 → 自动退化为确定性路径，不抛错、不阻塞。
 */
export declare function selectAssociativeRecall(entries: readonly IndexEntry[], query: RecallTextQuery | string, now: UtcInstant, decay?: DecayPolicy, config?: MemoryConfig, options?: AssociativeRecallOptions): Promise<AssociativeSelection>;
/**
 * 当 harness 的 recall 端口不是 createFileRecall（拿不到 IndexEntry/语义元数据）时，
 * 用普通 RecallMatch 做同一套置信门控（无 zone/pin 信息，按热区、未置顶处理）。
 * 这样 associative 模式对任意端口都有一致行为，也便于测试预算逻辑。
 */
export declare function selectAssociativeFromMatches(matches: readonly (RecallResult & {
    readonly clue?: 'strong' | 'normal';
})[], intent: RecallIntentDecision, config?: MemoryConfig, focusText?: string, thresholdsInput?: Partial<SemanticThresholds>, nowIso?: string): AssociativeSelection;
export interface MemoryInjectionPlan {
    readonly tier: InjectionTier;
    /** 因预算只保留最紧凑线索（id/topic/短 gist/deepRead）的条目 id。 */
    readonly cueIds: readonly string[];
    /** 高置信但未放入 memories 的条数；0 表示没有溢出。 */
    readonly overflowCount: number;
    /** 溢出条目中最高优先的若干条紧凑线索（id+topic）。 */
    readonly overflowItems: readonly {
        readonly id: string;
        readonly topic: string;
    }[];
}
export interface InjectionPlanOptions {
    /** 绝对行数上限（config.inject_max_rows）。 */
    readonly maxRows: number;
    /** 最后硬顶（config.inject_max_tokens；<=0 视为关闭自动注入）。 */
    readonly hardMaxTokens: number;
    readonly count: (text: string) => number;
    readonly render: (entries: readonly AssociativeCandidate[], plan: MemoryInjectionPlan) => string;
    /** 当前真实用户文本（综合/高风险档位识别）；不传时只看 intent.signals。 */
    readonly currentText?: string;
    /** 必保项 id（按优先级）；不传则用 computeMustKeepIds 计算。 */
    readonly mustKeepIds?: readonly string[];
    /** 溢出线索最多列出几条 id+topic（默认 3）。 */
    readonly overflowItemLimit?: number;
    /** 时钟（判定最新决定用）。 */
    readonly nowMs?: number;
}
export interface InjectionPlanResult {
    readonly entries: readonly AssociativeCandidate[];
    readonly plan: MemoryInjectionPlan;
    readonly tier: InjectionTier;
    readonly tierMaxRows: number;
    readonly tierTargetTokens: number;
    readonly effectiveBudgetTokens: number;
    readonly hardMaxTokens: number;
    readonly estimatedTokens: number;
    readonly expandedCount: number;
    readonly cueCount: number;
    readonly overflowCount: number;
    readonly upgradedToSafe: boolean;
    readonly overHardCap: boolean;
    readonly mustKeepIds: readonly string[];
}
/** 档位选择：只有确实存在多条不同必保高置信记忆/明确综合/高风险时才升级。 */
export declare function chooseInjectionTier(high: readonly AssociativeCandidate[], _mustKeepIds: readonly string[], intent: RecallIntentDecision, currentText?: string): InjectionTier;
/**
 * 第一段自动注入规划：
 * 1. 先算档位（normal/strong/comprehensive）与必保项；
 * 2. 必保项按优先级逐个尝试完整卡 → 放不下先允许升到安全顶（hardMaxTokens，仅必保）→
 *    再放不下改为最紧凑线索（cueIds/deepRead）→ 连线索都放不下就留在 overflow 明确提示；
 * 3. 其余高置信项按边际价值/Token 成本贪心补位（不超过档位行数/目标预算）；
 * 4. 任何未进入 memories 的高置信条目都计入 overflowCount，并在渲染中明确提示另有 N 条。
 * 不会返回空（只要 high 非空且硬顶 > 0）：至少保留最高优先项（完整卡或紧凑线索）。
 */
export declare function planAssociativeInjection(highInput: readonly AssociativeCandidate[], intent: RecallIntentDecision, options: InjectionPlanOptions): InjectionPlanResult;
/** 把联想选择元数据挂在返回数组上（不增字段，不改数组元素形状）。 */
export declare function attachAssociativeOutcome<T extends object>(matches: T, selection: AssociativeSelection): T;
/** 取回 recall 端口挂在数组上的联想选择元数据；普通数组/其他实现返回 undefined。 */
export declare function getAssociativeOutcome(matches: unknown): AssociativeSelection | undefined;
