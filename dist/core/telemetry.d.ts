export declare const TELEMETRY_THRESHOLDS: Readonly<{
    warn: 3000;
    danger: 6000;
}>;
export declare const TELEMETRY_RETENTION_DAYS = 30;
export declare const TELEMETRY_CALL_KINDS: readonly ["auto_recall", "tool_recall", "tool_read", "tool_ack", "tool_logs"];
export type TelemetryCallKind = typeof TELEMETRY_CALL_KINDS[number];
export type TelemetryAlert = 'none' | 'warn' | 'danger';
export type TelemetryDecision = 'injected' | 'zero' | 'skipped' | 'tool_only' | 'error';
export type TelemetryTrigger = 'auto' | 'tool' | 'mixed' | 'none';
export type TelemetryTurnStatus = 'completed' | 'active' | 'aborted' | 'unknown';
export declare function classifyAlert(memoryTokens: number): TelemetryAlert;
/** 工具调用参数开销估算：工具名 + 参数 JSON 文本（固定 schema 不计）。 */
export declare function estimateToolCallOverhead(toolName: string, args: unknown): number;
/** 从宿主消息数组里倒序取最近一条真实用户消息 id（`role=user` 且 `source.kind=user`）。 */
export declare function deriveTurnIdFromMessages(messages: readonly unknown[]): string | null;
/** 从宿主 Session 对象（或带 deriveMessages 的对象）取当前轮真实用户消息 id。 */
export declare function resolveTurnIdFromSession(session: unknown): string | null;
export interface RecallInjectionInput {
    readonly root: string;
    readonly sessionId: string;
    readonly turnId?: string | null;
    /** 宿主 Session（可选）：缺 turnId 时从 deriveMessages 取真实用户消息 id。 */
    readonly session?: unknown;
    readonly callId?: string | null;
    readonly at?: string;
    readonly injectedAt?: string;
    readonly query?: string | null;
    /** 实际注入的完整渲染文本（renderRecall 结果，含 wrapper）。 */
    readonly renderedText?: string | null;
    /** 兼容别名。 */
    readonly rendered?: string | null;
    readonly text?: string | null;
    /** 已算好的注入 Token（缺 renderedText 时使用）。 */
    readonly memoryTokens?: number | null;
    readonly entries?: readonly unknown[] | null;
    readonly ids?: readonly string[] | null;
    readonly returnedCount?: number | null;
    readonly durationMs?: number;
    readonly hasMore?: boolean;
    readonly truncated?: boolean;
    readonly degraded?: boolean;
    readonly error?: unknown;
}
/**
 * 记录一次自动召回注入（完整注入块已实际进入上下文时调用）。
 * 永不抛错；返回是否成功持久化（失败不影响召回主流程）。
 */
export declare function recordRecallInjection(input: RecallInjectionInput): Promise<boolean>;
export interface MemoryToolCallInput {
    readonly root: string;
    readonly sessionId: string;
    readonly turnId?: string | null;
    readonly session?: unknown;
    readonly callId?: string | null;
    readonly kind: TelemetryCallKind;
    readonly toolName: string;
    readonly args?: unknown;
    /** 该次工具返回给模型的文本（render 结果）。 */
    readonly resultText: string;
    readonly returnedCount?: number | null;
    readonly ids?: readonly string[] | null;
    readonly hasMore?: boolean;
    readonly truncated?: boolean;
    readonly degraded?: boolean;
    readonly error?: unknown;
    readonly durationMs?: number;
    readonly at?: string;
    readonly query?: string | null;
}
/** 记录一次记忆工具调用（含分页/回执/日志工具）；同一 callId 幂等。永不抛错。 */
export declare function recordMemoryToolCall(input: MemoryToolCallInput): Promise<boolean>;
export interface RecallDecisionInput {
    readonly root: string;
    readonly sessionId: string;
    readonly turnId?: string | null;
    readonly session?: unknown;
    readonly decision: TelemetryDecision;
    readonly trigger?: TelemetryTrigger | null;
    readonly query?: string | null;
    readonly at?: string;
    /** 跳过/降级原因；会写入结构化运行日志（不落遥测正文）。 */
    readonly reason?: string | null;
    readonly ids?: readonly string[] | null;
}
/** 记录/更新一轮的召回判定（如零注入、跳过、错误）；同轮后续调用会合入同一轮次。 */
export declare function updateRecallDecision(input: RecallDecisionInput): Promise<boolean>;
export interface FinishTurnInput {
    readonly root: string;
    readonly sessionId: string;
    readonly turnId?: string | null;
    readonly status: 'completed' | 'aborted' | 'active' | 'unknown';
    readonly at?: string;
    readonly endedAt?: string | null;
}
/** 标记一轮结束/中止/进行中，便于面板显示中断状态与结束时间。 */
export declare function finishTurn(input: FinishTurnInput): Promise<boolean>;
export interface TelemetryCall {
    readonly callId: string;
    readonly at: string;
    readonly kind: TelemetryCallKind;
    readonly memoryTokens: number;
    readonly returnedCount: number;
    readonly durationMs: number;
    readonly hasMore: boolean;
    readonly truncated: boolean;
    readonly degraded: boolean;
    readonly error: string | null;
    readonly ids: readonly string[];
    readonly alert: TelemetryAlert;
}
export interface TelemetryTurn {
    readonly turnId: string;
    readonly sessionId: string;
    readonly startedAt: string;
    readonly endedAt: string | null;
    readonly status: TelemetryTurnStatus;
    readonly queryPreview: string;
    readonly decision: TelemetryDecision;
    readonly trigger: TelemetryTrigger;
    readonly totals: {
        readonly calls: number;
        readonly memoryTokens: number;
        readonly returnedCount: number;
    };
    readonly alert: TelemetryAlert;
    readonly calls: readonly TelemetryCall[];
}
export interface TelemetrySummary {
    readonly turns: number;
    readonly calls: number;
    readonly memoryTokens: number;
    readonly over3000: number;
    readonly over6000: number;
    readonly estimated: true;
}
export interface TelemetryResponse {
    readonly ok: boolean;
    readonly problem?: string;
    readonly generatedAt: string;
    readonly thresholds: {
        readonly warn: number;
        readonly danger: number;
    };
    readonly retentionDays: number;
    readonly summary: TelemetrySummary;
    readonly turns: readonly TelemetryTurn[];
    readonly hasMore: boolean;
    readonly nextCursor: string | null;
}
export interface TelemetryQueryInput {
    readonly root: string;
    readonly days?: number;
    readonly limit?: number;
    readonly before?: string | null;
    readonly now?: Date | string;
}
/**
 * 聚合 + 分页返回遥测（供 HTTP 路由与测试直接调用）。
 * 参数非法抛 RangeError/TypeError；存储读取失败返回 ok:false 结构化结果。
 */
export declare function getTelemetry(input: TelemetryQueryInput): Promise<TelemetryResponse>;
