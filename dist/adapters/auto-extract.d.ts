export interface ConversationMessage {
    readonly id: string;
    readonly role: string;
    readonly content?: readonly unknown[];
    readonly source?: {
        readonly kind?: string;
    };
}
export interface ExtractTarget {
    readonly provider: string;
    readonly model: string;
}
export interface LlmStreamLike {
    stream(options: Record<string, unknown>): AsyncIterable<Record<string, unknown>>;
}
export interface AutoExtractOptions {
    readonly root: string;
    readonly config?: Record<string, unknown>;
    readonly llm?: LlmStreamLike;
    readonly resolveModel?: () => ExtractTarget | undefined;
    /**
     * 直写正式库的回调（宿主注入 rememberCandidate）。
     * 返回值契约：{ kind?: 'created' | 'updated' | 'duplicate' | 'deferred' | 'rejected'; id?: string | null }。
     * - created / updated：计入 saved（updated 会按最新值覆盖同 key 的旧记忆，即 D1）；
     * - duplicate / deferred：计入跳过（deferred 表示进 pending 队列稍后重放）；
     * - rejected（如 pending 队列满 pending_full）或缺 kind：视为本次写入失败，保留缓冲重试；
     * - 抛出异常：同上，写入失败，保留缓冲重试。
     * 缺省时按「调用即成功」处理（兼容只记数的旧测试替身）。
     */
    readonly saveCandidate?: (candidate: ExtractCandidateInput, meta: {
        sessionId: string;
        at: string;
        runId?: string;
    }) => Promise<unknown>;
    readonly log?: {
        debug?(message: string, data?: unknown): void;
        info?(message: string, data?: unknown): void;
        warn?(message: string, data?: unknown): void;
        error?(message: string, data?: unknown): void;
    };
    readonly now?: () => string;
}
export interface ExtractCandidateInput {
    readonly topic: string;
    readonly summary: string;
    readonly tags: readonly string[];
    readonly confidence: string;
    readonly reason?: string;
}
export interface ExtractResult {
    readonly sessionId: string;
    /**
     * `truncated`：被 max-tokens 截断；
     * `invalid-output`：模型输出里找不到合法 JSON 数组（或模型没输出）。
     * `model-error`：模型流以 error/aborted 结束（如提供方不支持请求参数、超时）。
     * 三者都属于模型本轮没给出可用结果：保留缓冲、计入 3 次上限后放弃本轮，期间不推进水位。
     */
    readonly skipped?: 'busy' | 'too-few' | 'no-text' | 'idle' | 'empty' | 'no-output' | 'truncated' | 'invalid-output' | 'model-error';
    readonly written?: number;
    readonly saved?: number;
    readonly candidates?: number;
    readonly error?: true;
}
export interface AutoExtractor {
    recordBatch(sessionId: string, messages: readonly ConversationMessage[]): {
        added: number;
        counted: number;
    };
    record(sessionId: string, message: ConversationMessage): {
        added: number;
        counted: number;
    };
    extractSession(sessionId: string, options?: {
        force?: boolean;
    }): Promise<ExtractResult>;
    flush(options?: {
        force?: boolean;
    }): Promise<ExtractResult[]>;
    start(): void;
    dispose(): void;
    status(): Array<{
        sessionId: string;
        buffered: number;
        activity: number;
        watermark: string | null;
        lastActivityAt: number;
    }>;
}
/**
 * 为自动提取生成的入库写入构造安全的 runId。
 *
 * 短的 sessionId 保持旧格式 `auto-extract-<at>-<sessionId>`（非法字符替换为 `-`）；
 * 超长时截断前缀并用完整原串的 sha256 摘要补足，保证不超过锁记录上限且不同长会话不碰撞。
 */
export declare function autoExtractRunId(at: string, sessionId: string): string;
/** 可记录的发言：真实用户输入，或助手回复；召回注入的记忆不是对话内容。 */
export declare function isRecordableMessage(message: ConversationMessage | null | undefined): boolean;
export declare function createAutoExtractor(options: AutoExtractOptions): AutoExtractor;
