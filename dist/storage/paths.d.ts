export interface RootCheck {
    readonly ok: boolean;
    /** 致命问题：目录不可用。 */
    readonly problems: readonly string[];
    /** 可以放行但需要知情的问题（同步盘、网络盘）。 */
    readonly warnings: readonly string[];
}
export interface RootCheckOptions {
    /**
     * 允许把记忆根目录放在同步盘或网络盘上。
     *
     * 默认关闭：本地文件锁只在本机有效，两台设备同时写同一个 facts.md 会互相覆盖。
     * 用户明确知道并接受这个风险时再打开。
     */
    readonly allowUnsafe?: boolean;
}
/** UNC 路径：`\\server\share` 或 `//server/share`。 */
export declare function isNetworkPath(value: string): boolean;
/**
 * 本机映射的网络盘符（Z:\ 这类）。
 *
 * 纯字符串判定看不出 Z: 是网络映射还是本地盘：Windows 下读一次注册表
 * `HKCU\Network\<盘符>`（映射盘的持久记录），之后缓存；也支持
 * `DSH_MEMORY_MAPPED_DRIVES=Z,Q` 显式声明（测试/受管环境用）。
 * 识别失败时按「不是映射盘」继续，不因探测失败阻断启动。
 */
export declare function mappedNetworkDriveLetters(): ReadonlySet<string>;
/** 仅用于测试或环境变化后重新探测映射盘列表。 */
export declare function resetMappedNetworkDriveCache(): void;
/** 路径是否位于映射的网络盘符上（如 `Z:\vault`）。 */
export declare function isMappedNetworkDrive(value: string): boolean;
export declare function registerRootPolicy(root: string, allowUnsafe: boolean): void;
/** 返回命中的同步盘目录名，未命中为 null。 */
export declare function syncedSegment(value: string): string | null;
export declare function checkMemoryRoot(root: string, options?: RootCheckOptions): RootCheck;
/**
 * 写入门控：根策略不通过（`allow_unsafe_root=false` 且根在同步盘/网络盘/映射盘等）时直接拒绝，
 * 返回人话错误；`allow_unsafe_root=true` 时保留告警但不拦（D4）。
 */
export declare function assertRootWritable(root: string, options?: RootCheckOptions): void;
/**
 * `candidate` 解析后是否仍在 `root` 内。绝对路径按自身解析；相对路径按 `root` 解析。
 * 等值视为在内（root 自身）。
 */
export declare function isWithin(root: string, candidate: string): boolean;
export declare function assertWithin(root: string, candidate: string): string;
