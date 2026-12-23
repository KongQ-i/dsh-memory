import type { MemoryConfig } from '../config.js';
import type { AssociativeRecallOptions } from '../core/associative.js';
import type { DecayPolicy } from '../core/decay.js';
import type { UtcInstant } from '../contracts.js';
import type { HitRecorder } from './hit-recorder.js';
import type { HarnessRecallOptions } from './harness.js';
export interface FileRecallOptions {
    readonly root: string;
    readonly config?: MemoryConfig;
    readonly decay?: DecayPolicy;
    readonly now?: () => UtcInstant;
    /** 联想/语义选项；传 false 关闭语义增强（仍保留门控与置信校准）。 */
    readonly associative?: AssociativeRecallOptions | false;
}
export interface FileRecallPluginOptions {
    /** 'admitted' 时不写注入时命中，改由事件重放消费者记账。 */
    readonly hitMode?: 'injected' | 'admitted';
    readonly hitRecorder?: HitRecorder;
    /** 覆盖默认的注入即记钩子；admitted 的契约探测 / 降级由 `apply` 装配。 */
    readonly onInjected?: HarnessRecallOptions['onInjected'];
    /** 2.6.0 有目的联想召回开关；默认 true。false 时回退 2.5 旧适配器路径（保持兼容/对照）。 */
    readonly associative?: boolean;
    /** 是否启用本地保守使用归因落盘（.runtime/usage）；默认 true。 */
    readonly usageFeedback?: boolean;
    /** 传给联想核心的语义选项（测试可注入 fake encoder / 关闭语义）。 */
    readonly associativeOptions?: AssociativeRecallOptions;
    /** 覆盖默认的保守归因输出端口。 */
    readonly onUsage?: HarnessRecallOptions['onUsage'];
    /** 召回遥测端口（供运行日志/调用追踪接线）。 */
    readonly onTelemetry?: HarnessRecallOptions['onTelemetry'];
}
export declare function createFileRecall(options: FileRecallOptions): HarnessRecallOptions['recall'];
/**
 * 文件库 + 默认 token 计数组成的完整召回插件。
 * 默认在注入当刻写 hits 分片；若调用方提供已提交事件重放（hitMode: 'admitted'），
 * 则改由重放消费者写入，避免重复计数。
 */
export declare function createFileRecallPlugin(root: string, config?: MemoryConfig, options?: FileRecallPluginOptions): {
    name: string;
    inject: string[];
    apply(ctx: import("@deepseek-ai/cordis").Context): void;
};
export interface RecallPluginConfig {
    readonly memory_root?: string;
    /** 只有宿主确实能重放已提交会话事件时才设为 'admitted'；默认 'injected'。 */
    readonly hit_mode?: 'injected' | 'admitted';
}
export interface RecallPluginContext {
    plugin(plugin: unknown, config?: unknown): unknown;
    on?(name: string, handler: (...args: any[]) => void): unknown;
}
/**
 * 降级路径已按 injected 记账、等待其提交事件来对账的注入表。
 * 纯内存、有界：key = sessionId + injectedAt，不同会话/不同步互不串；
 * 每次写入或对账前先清过期项，再按插入顺序淘汰最旧项，保证不超过 max 条。
 */
export interface ProvisionalInjections {
    readonly entries: Map<string, number>;
    readonly max: number;
    readonly ttlMs: number;
}
export declare function createProvisionalInjections(max?: number, ttlMs?: number): ProvisionalInjections;
/** 登记一条已降级记为 injected 的注入；超过上限时从最旧开始淘汰。 */
export declare function rememberProvisional(state: ProvisionalInjections, sessionId: string, injectedAt: string, now?: number): void;
/** 取出（消费）并删除匹配的 provisional 记录；过期项先清掉，返回 false 时调用方走 confirmed 记账。 */
export declare function takeProvisional(state: ProvisionalInjections, sessionId: string, injectedAt: string, now?: number): boolean;
/**
 * 可选插件行：`dsh-memory/recall`。
 *
 * 召回会往每个请求里注入记忆上下文，属于有行为影响的开关，所以默认不在包里启用，
 * 由用户在 profile patch 中显式加一行。
 */
export declare function apply(ctx: RecallPluginContext, config?: RecallPluginConfig): void;
