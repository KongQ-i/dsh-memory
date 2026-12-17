import type { UtcInstant } from '../contracts.js';
import type { RecallMatch } from './harness.js';
export interface InjectedRecallInfo {
    readonly sessionId: string;
    readonly injectedAt: UtcInstant;
    readonly entries: readonly RecallMatch[];
}
export interface HitRecorder {
    readonly onInjected: (info: InjectedRecallInfo) => Promise<number>;
    readonly onAdmitted: (sessionId: string, event: unknown) => Promise<number>;
}
/** 返回成功写入的命中条数；单条失败不影响其他条目，也不该让请求失败。 */
export declare function recordInjectedHits(root: string, sessionId: string, injectedAt: UtcInstant, entries: readonly RecallMatch[], stage?: 'injected' | 'confirmed'): Promise<number>;
/** 重放消费者入口：只认已提交且内容自洽的 user/message 事件。 */
export declare function recordAdmittedRecallEvent(root: string, sessionId: string, event: unknown): Promise<number>;
/**
 * 契约切换用（admitted 降级）：确认某个“已提交召回消息”事件确实到达，但这条注入
 * 已经由降级路径按 injected 记过账；这里只占用回执、不再写 confirmed，避免同一条消息
 * 双记。回执占用后，同一事件的后续重放同样会被挡住。
 */
export declare function acknowledgeAdmittedRecallEvent(root: string, sessionId: string, event: unknown): Promise<boolean>;
export declare function createHitRecorder(root: string): HitRecorder;
