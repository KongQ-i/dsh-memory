export interface ScanRule {
    readonly name: string;
    readonly pattern: RegExp;
}
export interface ScanFinding {
    readonly rule: string;
    readonly location: string;
    readonly sha256_16: string;
    readonly masked: string;
}
/**
 * 统一敏感规则集：写入拦截（assertClean）、导入扫描（containsSecret）与自动提取过滤
 * （core/extract-rules.ts 的 SENSITIVE_PATTERNS 直接引用这里）共用同一组规则。
 *
 * 「赋值式」规则要求字段名 + 连接符 + 值，或已知密钥/证件/银行卡形态；裸词
 * （token 计数、密码学、secret 这个词、身份证照片）不会命中。
 */
export declare const DEFAULT_RULES: readonly ScanRule[];
/** 单一事实来源：导入扫描与写入拦截共用同一组规则。 */
export declare function containsSecret(text: string, rules?: readonly ScanRule[]): boolean;
export declare function maskSecret(value: string): string;
export declare function scanText(text: string, location: string, rules?: readonly ScanRule[]): readonly ScanFinding[];
/** 逐个字段扫描，`location` 取字段名。 */
export declare function scanFields(fields: Readonly<Record<string, string | null | undefined>>, rules?: readonly ScanRule[]): readonly ScanFinding[];
/** 命中即拒绝；错误消息只含规则名与字段名。 */
export declare function assertClean(fields: Readonly<Record<string, string | null | undefined>>, rules?: readonly ScanRule[]): void;
