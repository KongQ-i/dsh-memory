export type ContinuationKind = 'continuation' | 'topical';
export interface ContinuationClassification {
    readonly kind: ContinuationKind;
    /** 剥离填充词后剩下的具体内容；纯承接为空串。 */
    readonly residue: string;
}
/**
 * 保守分层：把当前消息（单串或多段）拆成承接填充与剩余具体内容。
 * - 纯承接 → `{ kind: 'continuation', residue: '' }`；
 * - 只要还有任何具体内容（或单独出现的泛化动作/纯礼貌语）→ `{ kind: 'topical', residue }`。
 */
export declare function classifyContinuation(currentTexts: readonly string[]): ContinuationClassification;
/** 当前消息是否只是承接/填充（不含任何需要检索的新实词）。 */
export declare function isContinuationOnly(currentTexts: readonly string[]): boolean;
/**
 * 文本里是否出现承接提示词或弱指令词（继续/接着/下一步/检查/查看/帮我… 或英文 continue/go on 等）。
 * 排序层用它把「继续排查支付回调丢单」这类带承接动词的新主题里，泛化动作词（排查/修复/优化…）
 * 降为弱词贡献，只让剩余的具体新主题实词取得资格；普通查询「灰度 发布 回滚」「灰度发布」不受影响。
 */
export declare function hasContinuationMarker(text: string): boolean;
/**
 * 该 token 是否完全由泛化动作词组成（如「排查」「修复」「优化」「发布」「处理」），
 * 且不含承接提示词/弱指令词。排序层用它决定：当同一段查询里还有其它具体实词时，
 * 这些泛化动作词只作弱词贡献，不能单独给候选资格；单独查询「发布」仍算主题词。
 */
export declare function isGenericActionOnly(text: string): boolean;
