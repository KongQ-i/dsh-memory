const defaults = {
  memory_root: '~/.dsh/memory',
  display_timezone: 'Asia/Shanghai',
  protect_hours: 24,
  decay_half_life_hours: 336,
  fade_cand_hours: 720,
  fade_at_hours: 720,
  delete_at_hours: 2160,
  fade_min_observe_hours: 72,
  /** 预留：trash/ 目录的保留天数，由 storage/retention.js 消费。 */
  trash_days: 30,
  recall_threshold: 2,
  exact_floor: 2,
  tag_exact: 3,
  tag_prefix: 2,
  tag_assoc: 1.5,
  summary_per_word: 0.6,
  summary_cap: 2,
  /** 摘要通道的硬门槛：R 低于它时摘要分不计入（v6 正文的"只在 R≥0.8 有效"）。 */
  summary_gate_strength: 0.8,
  rep_cap: 6,
  rep_per_hour_cap: 3,
  inject_max_rows: 120,
  inject_max_tokens: 3000,
  deep_read_tokens: 2400,
  /** 预留：一次深读最多扫描的正文文件数；当前实现固定扫描 facts/faded 两份。 */
  deep_read_files: 2,
  new_per_hour: 8,
  new_per_day: 48,
  batch_total: 24,
  batch_update: 10,
  /** 预留：v6 早期规划过启发式冲突判定，用户已确认不做，保留仅为兼容旧 profile。 */
  batch_conflict: 5,
  pending_stale_days: 7,
  fuse_ratio: 0.2,
  fade_fuse_floor: 20,
  trash_fuse_cap: 20,
  index_max_rows: 120,
  crowded_demote_rows: 20,
  lock_ttl_s: 90,
  lock_heartbeat_s: 15,
  /** 锁最大建议持有时间；用于校验 0 < heartbeat < hold_max < ttl，不强制中断长任务。 */
  lock_hold_max_s: 60,
  /** .txn 遗留日志的保留小时数，由 storage/retention.js 消费。 */
  snapshot_keep_h: 48,
  /** backups/ 快照保留天数。 */
  backup_keep_days: 14,
  /** hits/consumed 分片保留天数。 */
  stream_keep_days: 7,
  /**
   * 记忆库总容量上限（INDEX 条数）。达到后归档阶段按衰减强度降级/清理，
   * 准入侧也不再接受新条目。热区上限 index_max_rows 与正文上限 facts_max_lines
   * 若显式配得比它大，会被收敛到它，避免总容量被绕过。
   */
  memory_max_entries: 1800,
  /** 准入硬上限：facts.md 达到该行数后新增候选退回 pending。 */
  facts_max_lines: 200,
  /**
   * 冷区正文行数上限（= 冷区容量）。不显式配置时由 resolveConfig 按
   * 「memory_max_entries - facts_max_lines」推出来：写死 500 会让 2600/3400 档位
   * 永远到不了（冷区先被修剪，总容量形同虚设）。
   */
  faded_max_lines: 500,
  // --- 安全与资源上限（0.7.2 起生效） ---
  max_field_chars: 4000,
  max_pending_rows: 500,
  max_scan_file_bytes: 2_097_152,
  max_extra_roots: 8,
  // 额外导入根目录与迁移目标的显式白名单；为空时完全禁用对应能力。
  allowed_import_roots: [] as readonly string[],
  allowed_relocate_roots: [] as readonly string[],
  /**
   * 允许记忆根目录位于同步盘/网络盘（含映射网络盘符）。
   * 默认 false：写入入口会直接拒绝并说明原因；true 时放行但状态保留告警。
   */
  allow_unsafe_root: false,
};

export type MemoryConfig = Readonly<typeof defaults>;

export const DEFAULT_CONFIG: MemoryConfig = Object.freeze(defaults);

/**
 * 记忆库容量五档（步长 800，围绕原来的 1800 向上下各扩一档）。
 * 面板只允许在这五档之间切换（`/config` POST 会校验），核心的 resolveConfig
 * 仍然接受任意正整数——测试与 profile 里的小值需要它。
 */
export const CAPACITY_TIERS: readonly number[] = Object.freeze([1000, 1800, 2600, 3400, 4200]);

/** 热区占「记忆上限」的比例：五档对应 180 / 324 / 468 / 612 / 756 条。 */
const HOT_SHARE = 0.18;

export function isCapacityTier(value: number): boolean {
  return CAPACITY_TIERS.includes(value);
}

const arrayKeys = new Set(['allowed_import_roots', 'allowed_relocate_roots']);

const fractionalKeys = new Set([
  'recall_threshold', 'exact_floor', 'tag_exact', 'tag_prefix', 'tag_assoc',
  'summary_per_word', 'summary_cap', 'summary_gate_strength', 'fuse_ratio',
]);

/** 在校验通过后用于组装的中间形态：属性可写，值类型与 MemoryConfig 一致。 */
type MutableConfig = { -readonly [Key in keyof MemoryConfig]: MemoryConfig[Key] };

export function resolveConfig(input: unknown = {}): MemoryConfig {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError('配置必须是对象');
  }
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaults, key))
      throw new TypeError(`未知配置项: ${key}`);
    const expected = defaults[key as keyof typeof defaults];
    if (arrayKeys.has(key)) {
      if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim() !== ''))
        throw new TypeError(`配置必须为非空字符串数组: ${key}`);
      continue;
    }
    if (typeof value !== typeof expected)
      throw new TypeError(`配置类型错误: ${key}`);
    if (typeof value === 'number' && (!Number.isFinite(value) || value < 0)) {
      throw new RangeError(`配置必须为有限非负数: ${key}`);
    }
    if (typeof value === 'number' && !fractionalKeys.has(key) && !Number.isInteger(value)) {
      throw new RangeError(`配置必须为整数: ${key}`);
    }
  }
  const config: MutableConfig = { ...defaults, ...(input as Partial<MutableConfig>) };
  config.allowed_import_roots = Object.freeze([...config.allowed_import_roots]);
  config.allowed_relocate_roots = Object.freeze([...config.allowed_relocate_roots]);
  if (!config.memory_root.trim())
    config.memory_root = defaults.memory_root;
  if (config.decay_half_life_hours === 0)
    throw new RangeError('衰减半衰期必须大于 0');
  new Intl.DateTimeFormat('en', { timeZone: config.display_timezone });
  if (config.fade_cand_hours !== config.fade_at_hours) {
    throw new RangeError('v6 未定义两个候选阈值不同时的优先级');
  }
  if (config.delete_at_hours < config.fade_at_hours)
    throw new RangeError('删除阈值不得小于移冷阈值');
  if (config.fuse_ratio > 1)
    throw new RangeError('fuse_ratio 不得大于 1');
  if (config.summary_gate_strength > 1)
    throw new RangeError('summary_gate_strength 不得大于 1');
  if (!(config.lock_heartbeat_s > 0 && config.lock_heartbeat_s < config.lock_hold_max_s
    && config.lock_hold_max_s < config.lock_ttl_s)) {
    throw new RangeError('锁时间必须满足 0 < heartbeat < hold_max < ttl');
  }
  // 总容量是天花板：热区上限与正文上限不得比它更大，否则「最大记忆数」形同虚设。
  if (config.memory_max_entries < 1)
    throw new RangeError('memory_max_entries 必须大于 0');
  // 热区上限 = 总容量的 18%（五档：180 / 324 / 468 / 612 / 756），未显式配置时自动推导。
  // 写死 120 的问题：2600 以上的档位热区永远填不满，档位只是把冷区放大，热区没变。
  // 18% 的取法：置顶 + 常规偏好/约定大约占这个比例，剩下 82% 留给冷区淘汰。
  if (!Object.hasOwn(input, 'index_max_rows')) {
    config.index_max_rows = Math.max(20, Math.round(config.memory_max_entries * HOT_SHARE));
  }
  config.index_max_rows = Math.min(config.index_max_rows, config.memory_max_entries);
  // 正文行数与热区条数 1:1（每条热区记忆一行正文）；未显式配置时跟随热区上限，
  // 这样「热区能装多少」和「facts.md 能写多少行」不会互相卡住。
  if (!Object.hasOwn(input, 'facts_max_lines')) {
    config.facts_max_lines = config.index_max_rows;
  }
  config.facts_max_lines = Math.min(config.facts_max_lines, config.memory_max_entries);
  // 冷区上限：没显式配就按「总容量 - 热区正文上限」推。这样 facts(200) + faded(容量-200)
  // 正好等于总容量，1800/2600/3400 三档才是真的可达到的容量。
  // 小容量（测试与 profile 里的个位数）不能让 facts 把冷区挤成 0，最多占一半。
  if (!Object.hasOwn(input, 'faded_max_lines')) {
    const factsCap = Math.min(config.facts_max_lines, Math.max(1, Math.floor(config.memory_max_entries / 2)));
    config.faded_max_lines = Math.max(1, config.memory_max_entries - factsCap);
  }
  // 冷区上限是「库满之后还能进新记忆」的出口：必须小于总容量，否则冷区顶到总容量时
  // 一条都回收不了，库又会停在上限上再也不动。
  if (config.faded_max_lines < 1)
    throw new RangeError('faded_max_lines 必须大于 0');
  config.faded_max_lines = Math.min(config.faded_max_lines, config.memory_max_entries);
  return Object.freeze(config);
}

/**
 * 宿主 profile patch 里会夹带插件级开关（auto_import、allow_unsafe_root、auto_archive…），
 * 这些不是确定性核心的配置项，直接交给 resolveConfig 会因"未知配置项"被拒。
 * 这里先投影出核心认识的子集再校验。
 */
export function resolvePluginConfig(input: unknown = {}): MemoryConfig {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new TypeError('配置必须是对象');
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (Object.hasOwn(defaults, key))
      picked[key] = value;
  }
  return resolveConfig(picked);
}
