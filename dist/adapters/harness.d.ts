import type { Context } from '@deepseek-ai/cordis';
import type { MessageId } from '@deepseek-ai/dsh-llm';
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session';
import type { MemoryConfig } from '../config.js';
import type { RecallResult, UtcInstant } from '../contracts.js';
import type { TokenCodec } from './ports.js';
export interface RecallMatch extends RecallResult {
    readonly clue: 'strong' | 'normal';
}
/** 历史查询段：纯文本，或带显式权重（0..1）的文本；与 ranking 的 RecallHistoryItem 结构一致。 */
export type RecallHistorySegment = string | {
    readonly text: string;
    readonly weight?: number;
};
export interface RecallRequest {
    readonly sessionId: SessionId;
    /** 当前轮查询文本（= 本轮真实用户文本以换行拼接）。历史上下文单独放在 `history`。 */
    readonly query: string;
    /**
     * 当前轮 `claimed` 里的真实用户文本分段（仅 `role==='user'` 且 `source.kind==='user'`）。
     * `query` 与它同源；保留分段便于需要按消息计权的召回实现读取。
     */
    readonly current?: readonly string[];
    /**
     * 此前已提交的真实用户/助手文本（旧 → 新，仅 user/source.kind==='user' 与
     * assistant/source.kind==='model' 的 text 块），已去重并受长度预算约束。
     * harness 输出带角色权重的 `{ text, weight }`：真实用户 0.6→0.3、助手 0.3→0.15。
     */
    readonly history?: readonly RecallHistorySegment[];
    readonly signal: AbortSignal;
}
export interface InjectedRecall {
    readonly sessionId: SessionId;
    readonly injectedAt: UtcInstant;
    readonly entries: readonly RecallMatch[];
}
export interface HarnessRecallOptions {
    readonly config: MemoryConfig;
    readonly tokens: Pick<TokenCodec, 'count'>;
    readonly recall: (request: RecallRequest) => Promise<readonly RecallMatch[]>;
    /** 命中采集钩子；注入确认后调用。与"已提交事件重放"二选一，不要同时启用。 */
    readonly onInjected?: (info: InjectedRecall) => void | Promise<void>;
}
export interface MemoryRecallSource {
    readonly kind: 'dsh-memory-recall';
    readonly form: 'recall';
    readonly version: 1;
    readonly sessionId: SessionId;
    /** 注入时刻；供面板与命中采集核对，重放侧以事件时间为准。 */
    readonly injectedAt: UtcInstant;
    readonly entries: readonly RecallMatch[];
}
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        'dsh-memory-recall': MemoryRecallSource;
    }
}
export interface AdmittedRecall {
    readonly key: string;
    readonly sessionId: SessionId;
    readonly messageId: MessageId;
    readonly eventSeq: SessionSeq;
    readonly injectedAt: UtcInstant;
    readonly entries: readonly RecallMatch[];
}
export declare function createHarnessRecallPlugin(options: HarnessRecallOptions): {
    name: string;
    inject: string[];
    apply(ctx: Context): void;
};
export declare function readAdmittedRecall(sessionId: SessionId, event: SessionEvent): AdmittedRecall | null;
