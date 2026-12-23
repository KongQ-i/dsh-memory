import type { IncomingMessage, ServerResponse } from 'node:http';
export declare const STATUS_PATH = "/plugins/dsh-memory/status";
export declare const CONFIG_PATH = "/plugins/dsh-memory/config";
export declare const RECLAIM_PATH = "/plugins/dsh-memory/reclaim";
export declare const TELEMETRY_PATH = "/plugins/dsh-memory/telemetry";
export declare const ENTRY_PATH = "/plugins/dsh-memory/entry";
export interface MemoryPluginConfig {
    /** 专属记忆根目录；默认 `~/.dsh/memory`。 */
    readonly memory_root?: string;
    /** 每天自动收拢一次本机其他工具的记忆；默认 true。 */
    readonly auto_import?: boolean;
    /** 启动崩溃恢复与 UTC 整点小时归档调度；默认 true。 */
    readonly auto_archive?: boolean;
    /** 额外导入目录白名单；为空时 memory_import_apply.extra_roots 一律拒绝。 */
    readonly allowed_import_roots?: readonly string[];
    /** 迁移目标白名单；为空时 memory_relocate 一律拒绝。 */
    readonly allowed_relocate_roots?: readonly string[];
    /**
     * 允许记忆根目录位于同步盘或网络盘。默认 false：
     * 本地文件锁不跨设备生效，多端同时写同一个 facts.md 会互相覆盖。
     */
    readonly allow_unsafe_root?: boolean;
    /** 每次请求注入相关记忆并记录命中；默认 false（会增加每个请求的上下文）。 */
    readonly auto_recall?: boolean;
    /** 对话空闲后自动提取候选；默认 true。 */
    readonly auto_extract?: boolean;
    /** 提取结果直接写正式库（false 时退回 inbox 等确认）；默认 true。 */
    readonly auto_confirm?: boolean;
    /** 每天第一次启动整合相似记忆；默认 true。 */
    readonly auto_consolidate?: boolean;
    /** 整合相似度阈值（0–1，开区间）；默认 0.58。 */
    readonly consolidate_threshold?: number;
    /** 自动提取的空闲门槛（分钟）；默认 10。 */
    readonly extract_idle_minutes?: number;
    /** 自动提取的最少发言条数；默认 6。 */
    readonly extract_min_messages?: number;
    /** 记忆库总容量上限（面板只允许在三档之间切换）。 */
    readonly memory_max_entries?: number;
    /** 面板底图（星云）开关。 */
    readonly nebula_bg?: boolean;
    /** 面板底图不透明度（0–1）。 */
    readonly nebula_opacity?: number;
}
/** 面板路由的两种注册形态：只读 `resource`，或自己接管 req/res 的 `handler`。 */
type RouteRegistration = {
    readonly path: string;
    readonly resource?: (request: Request) => Promise<Response>;
    readonly kind?: 'exact';
    readonly handler?: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
};
export interface PluginHostContext {
    readonly webServer: {
        register(route: RouteRegistration): () => void;
    };
    /**
     * Cordis 的 `get()` 是安全访问：未注入的服务返回 undefined 而不是抛错。
     * 直接用 `ctx.tools` 会在没有 `inject: ['tools']` 时抛 "cannot get property"。
     */
    get?(name: string): unknown;
    effect(cleanup: () => () => void, label?: string): () => void;
    /** 会话事件订阅；宿主未提供时按「采不到事件」降级。 */
    on?(name: string, handler: (...args: any[]) => unknown): (() => void) | undefined;
    /** 挂载子插件（`dsh-memory/recall` 用）。 */
    plugin(plugin: unknown, config?: unknown): unknown;
    /** 当前插件在 profile 里的条目，面板读写配置要用。 */
    readonly fiber?: {
        readonly entry?: {
            readonly config?: Record<string, unknown>;
        };
    };
}
export declare const inject: string[];
export declare function resolveMemoryRoot(configured?: string, env?: NodeJS.ProcessEnv): string;
export declare function apply(ctx: PluginHostContext, config?: MemoryPluginConfig): void;
export {};
