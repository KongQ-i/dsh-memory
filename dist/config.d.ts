declare const defaults: {
    memory_root: string;
    display_timezone: string;
    protect_hours: number;
    decay_half_life_hours: number;
    fade_cand_hours: number;
    fade_at_hours: number;
    delete_at_hours: number;
    fade_min_observe_hours: number;
    /** 预留：trash/ 目录的保留天数，由 storage/retention.js 消费。 */
    trash_days: number;
    recall_threshold: number;
    exact_floor: number;
    tag_exact: number;
    tag_prefix: number;
    tag_assoc: number;
    summary_per_word: number;
    summary_cap: number;
    /** 摘要通道的硬门槛：R 低于它时摘要分不计入（v6 正文的"只在 R≥0.8 有效"）。 */
    summary_gate_strength: number;
    rep_cap: number;
    rep_per_hour_cap: number;
    inject_max_rows: number;
    inject_max_tokens: number;
    deep_read_tokens: number;
    /** 预留：一次深读最多扫描的正文文件数；当前实现固定扫描 facts/faded 两份。 */
    deep_read_files: number;
    new_per_hour: number;
    new_per_day: number;
    batch_total: number;
    batch_update: number;
    /** 预留：v6 早期规划过启发式冲突判定，用户已确认不做，保留仅为兼容旧 profile。 */
    batch_conflict: number;
    pending_stale_days: number;
    fuse_ratio: number;
    fade_fuse_floor: number;
    trash_fuse_cap: number;
    index_max_rows: number;
    crowded_demote_rows: number;
    lock_ttl_s: number;
    lock_heartbeat_s: number;
    /** 锁最大建议持有时间；用于校验 0 < heartbeat < hold_max < ttl，不强制中断长任务。 */
    lock_hold_max_s: number;
    /** .txn 遗留日志的保留小时数，由 storage/retention.js 消费。 */
    snapshot_keep_h: number;
    /** backups/ 快照保留天数。 */
    backup_keep_days: number;
    /** hits/consumed 分片保留天数。 */
    stream_keep_days: number;
    /**
     * 记忆库总容量上限（INDEX 条数）。达到后归档阶段按衰减强度降级/清理，
     * 准入侧也不再接受新条目。热区上限 index_max_rows 与正文上限 facts_max_lines
     * 若显式配得比它大，会被收敛到它，避免总容量被绕过。
     */
    memory_max_entries: number;
    /** 准入硬上限：facts.md 达到该行数后新增候选退回 pending。 */
    facts_max_lines: number;
    /**
     * 冷区正文行数上限（= 冷区容量）。不显式配置时由 resolveConfig 按
     * 「memory_max_entries - facts_max_lines」推出来：写死 500 会让 2600/3400 档位
     * 永远到不了（冷区先被修剪，总容量形同虚设）。
     */
    faded_max_lines: number;
    max_field_chars: number;
    max_pending_rows: number;
    max_scan_file_bytes: number;
    max_extra_roots: number;
    allowed_import_roots: readonly string[];
    allowed_relocate_roots: readonly string[];
    /**
     * 允许记忆根目录位于同步盘/网络盘（含映射网络盘符）。
     * 默认 false：写入入口会直接拒绝并说明原因；true 时放行但状态保留告警。
     */
    allow_unsafe_root: boolean;
};
export type MemoryConfig = Readonly<typeof defaults>;
export declare const DEFAULT_CONFIG: MemoryConfig;
/**
 * 记忆库容量五档（步长 800，围绕原来的 1800 向上下各扩一档）。
 * 面板只允许在这五档之间切换（`/config` POST 会校验），核心的 resolveConfig
 * 仍然接受任意正整数——测试与 profile 里的小值需要它。
 */
export declare const CAPACITY_TIERS: readonly number[];
export declare function isCapacityTier(value: number): boolean;
export declare function resolveConfig(input?: unknown): MemoryConfig;
/**
 * 宿主 profile patch 里会夹带插件级开关（auto_import、allow_unsafe_root、auto_archive…），
 * 这些不是确定性核心的配置项，直接交给 resolveConfig 会因"未知配置项"被拒。
 * 这里先投影出核心认识的子集再校验。
 */
export declare function resolvePluginConfig(input?: unknown): MemoryConfig;
export {};
