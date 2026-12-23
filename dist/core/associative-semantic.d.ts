/**
 * 本地向量增强的可选桥接层（2.6.0 有目的联想召回）。
 *
 * 约定（与 semantic-embedding 代理对齐）：
 * - 语义模块位于 `./semantic-index.ts`（编译后 `./semantic-index.js`），导出
 *   `createSemanticIndex()`；索引实例的 `tryQuery(entries, text, opts)` 永不抛错，
 *   返回 `{ ok: true, candidates }` 或 `{ ok: false, degraded: true, error: { code } }`；
 *   `status()` 同步返回 `{ state, cache: { diskEntries, ... } }`；`warmup()` / `build()` 负责
 *   后台加载模型与分批建向量索引。
 * - 本文件是**可选依赖**：动态按扩展名探测导入，模块不存在 / 模型未就绪 / 超时 / 抛错
 *   一律返回 `{ ok: false, degraded }`，绝不阻塞或打断确定性召回。
 * - 自动联想查询只对 **已 ready 且向量缓存覆盖当前库** 的索引发起（热查询 ~17ms，
 *   600ms 预算足够）；模型未加载或缓存不足时立刻降级为确定性路径。预热/建缓存由宿主
 *   在启动后台调用 `warmupAssociativeSemantic(entries)`（recall-source 的插件挂载会做一次
 *   非测试环境下的后台预热），不在 pre-step 临界路径里加载 568MB 模型。
 * - 不使用任何静态 `import type` 引用语义模块，保证 dist 自检不产生悬空声明引用。
 */
export interface SemanticQueryEntry {
    readonly id: string;
    readonly topic: string;
    readonly summary: string;
    readonly tags?: readonly string[];
}
export interface SemanticCandidateSignal {
    readonly id: string;
    /** 余弦相似度（-1..1，0 表示无关/缺失）；调用方按校准阈值过滤。 */
    readonly similarity: number;
    readonly score?: number;
}
export interface SemanticQuerySignal {
    readonly ok: boolean;
    readonly candidates: readonly SemanticCandidateSignal[];
    /** 降级原因码（MODEL_MISSING / TIMEOUT / NOT_READY:idle / MODULE_MISSING / …）。ok=false 时必有。 */
    readonly degraded?: string;
    readonly durationMs?: number;
}
export interface SemanticBridgeOptions {
    readonly timeoutMs?: number;
    readonly topK?: number;
    readonly minSimilarity?: number;
    readonly signal?: AbortSignal;
}
export type SemanticQueryFn = (entries: readonly SemanticQueryEntry[], text: string, options: SemanticBridgeOptions) => Promise<SemanticQuerySignal>;
export interface SemanticWarmupResult {
    readonly ok: boolean;
    readonly state?: string;
    readonly degraded?: string;
    readonly indexed?: number;
    readonly total?: number;
    readonly durationMs?: number;
}
/** 自动联想路径的默认超时：交互级延迟优先（热查询实测 ~17ms）。 */
export declare const DEFAULT_SEMANTIC_TIMEOUT_MS = 600;
/** 失败后退避时长，避免异常情况下每轮重复尝试。 */
export declare const SEMANTIC_COOLDOWN_MS = 30000;
/** 未就绪类错误退避更久：模型/运行时缺失通常不会在同一分钟内变化。 */
export declare const SEMANTIC_MISSING_COOLDOWN_MS: number;
/** 测试用：清空桥接单例与退避状态。 */
export declare function resetAssociativeSemanticBridge(): void;
/** 只读状态（供遥测/诊断）：不触发加载。 */
export declare function associativeSemanticStatus(): {
    readonly ready: boolean;
    readonly lastDegraded: string | null;
};
/**
 * 宿主启动时的后台预热/建缓存（幂等、永不抛错；应在插件挂载时 fire-and-forget 调用）：
 * 1) warmup 预加载模型；2) 若向量缓存覆盖不足则后台分批 build（不写库、不改 entries）。
 * 构建期间自动联想走确定性路径；完成后下一轮自然启用语义增强。
 */
export declare function warmupAssociativeSemantic(entries?: readonly SemanticQueryEntry[]): Promise<SemanticWarmupResult>;
/**
 * 默认语义查询端口：动态加载本地语义索引并执行有界查询。
 * 永不 reject；任何失败/未就绪都收成 `{ ok: false, candidates: [], degraded: code }`。
 */
export declare const defaultSemanticQuery: SemanticQueryFn;
