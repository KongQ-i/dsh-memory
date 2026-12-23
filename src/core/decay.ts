import { DEFAULT_CONFIG, resolveConfig } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry, UtcInstant } from '../contracts.ts';
import { elapsedHours } from './time.ts';

export type RetentionClass = 'sticky' | 'preference' | 'normal' | 'ephemeral';

/**
 * 保留期分级：同一套衰减公式，按记忆类型给不同的半衰期倍率。
 *
 * 依据是 mcp-memory-service 的 retention_periods——单一半衰期会让「用户偏好」
 * 和「今天装了什么包」同寿命，而实测库里前者该常驻、后者该快点走。
 * 判定只用条目已有字段（pin / tags），不新增 INDEX 列，老库无需迁移：
 * 没命中词表的一律 normal。
 */
export const RETENTION_MULTIPLIERS: Readonly<Record<RetentionClass, number>> = Object.freeze({
  sticky: 4,
  preference: 2.5,
  normal: 1,
  ephemeral: 0.5,
});

/**
 * 显式保留期分类。
 *
 * 2.6.0 起易失型不再对标签做子串命中（`记忆迁移`/`外部导入` 曾因含“迁移”被误判成易失型，
 * 90 天变 45 天）。规则：
 *   1. 易失型只认规范化后的精确标签（EPHEMERAL_TAGS）或显式类别标签
 *      （`retention:ephemeral`、`类别:临时` 等，分隔符 `:` `：` `=` `/` 均可，大小写/全半角归一）；
 *   2. 偏好/长期只认精确标签、显式类别标签，或类别词位于标签开头/结尾的派生标签
 *      （如 `设计偏好`、`规则意识`），`非偏好`/`不规则` 这类紧邻否定的不算；
 *   3. 来源/元信息标签与其余标签一律归 normal；现有条目无需迁移，读取时即时重算。
 */
export function normalizeRetentionTag(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** 长期有效：习惯、约定、口径类（精确标签）。 */
export const PREFERENCE_TAGS: readonly string[] = Object.freeze([
  '偏好', '习惯', '约定', '规范', '禁忌', '称呼', '风格', '口径', '规则', '标准', '身份',
  '用户习惯', '对话约定', '用户偏好', '长期', '长期有效', '长期偏好', '偏好型',
]);

/** 一次性事件：装了什么、发了哪个版本、临时测试等（精确标签）。 */
export const EPHEMERAL_TAGS: readonly string[] = Object.freeze([
  '版本', '发布', '打包', '安装', '构建', '日志', '测试', '临时', '本次',
  '一次性', '临时测试', '构建产物',
]);

/** 来源/元信息标签：显式归普通保留（列出来便于审计与只读统计，不参与任何子串匹配）。 */
export const NEUTRAL_SOURCE_TAGS: readonly string[] = Object.freeze([
  '记忆迁移', '外部导入', '导入', '迁移', '迁移记忆', '来源', '元信息',
]);

const EXPLICIT_CATEGORY = /^(?:retention|category|type|class|类别|分类|保留期|保留类型)\s*[:=：\/]\s*(.+)$/;

const CATEGORY_ALIASES: Readonly<Record<string, RetentionClass>> = Object.freeze({
  sticky: 'sticky', pin: 'sticky', pinned: 'sticky', '置顶': 'sticky', '固定': 'sticky', '永久': 'sticky',
  preference: 'preference', pref: 'preference', preferences: 'preference',
  '偏好': 'preference', '偏好型': 'preference', '长期': 'preference', '长期保留': 'preference', '用户偏好': 'preference',
  ephemeral: 'ephemeral', temp: 'ephemeral', temporary: 'ephemeral', transient: 'ephemeral',
  '易失': 'ephemeral', '易失型': 'ephemeral', '临时': 'ephemeral', '一次性': 'ephemeral', '事件': 'ephemeral',
  normal: 'normal', regular: 'normal', '普通': 'normal', '普通保留': 'normal', '正常': 'normal', '常规': 'normal',
});

/**
 * 显式类别标签（`retention:preference` 等）解析为保留期类别；不是显式类别标签时返回 null。
 */
export function explicitCategoryTag(value: unknown): RetentionClass | null {
  const tag = normalizeRetentionTag(value);
  if (tag === '')
    return null;
  const matched = EXPLICIT_CATEGORY.exec(tag);
  if (matched === null)
    return null;
  const word = normalizeRetentionTag(matched[1]);
  return CATEGORY_ALIASES[word] ?? null;
}

const NEGATION_CHARS = '非不无未反';

/**
 * 偏好/长期标签：按规范化后的“类别词”做显式前缀/后缀匹配（不匹配任意中间子串）。
 * 例如 `前端设计偏好`、`规则意识`、`身份设定` 仍算偏好；`非偏好`、`不规则` 这类
 * 紧邻否定词的派生标签不算。只做锚定匹配是为了避免把任意含“偏好/规则”的短语误判成长期偏好，
 * 同时不把真实库里大量 `<限定词>偏好/约定/规范` 标签降级（降级会让它们比旧规则更早到期）。
 */
function matchesPreferenceTag(tag: string): boolean {
  for (const word of PREFERENCE_TAGS) {
    let index = tag.indexOf(word);
    while (index >= 0) {
      const atStart = index === 0;
      const atEnd = index + word.length === tag.length;
      if ((atStart || atEnd) && !(index > 0 && NEGATION_CHARS.includes(tag[index - 1] as string)))
        return true;
      if (atStart && index + word.length < tag.length && NEGATION_CHARS.includes(tag[index + word.length] as string))
        return false;
      index = tag.indexOf(word, index + 1);
    }
  }
  return false;
}

/**
 * 按条目已有字段（pin / tags）判定保留期类型；不新增存储列。
 *
 * 判定顺序：置顶 > 显式类别标签 > 偏好/长期标签 > 易失精确标签 > 普通。
 * 同时命中偏好与易失时按「更该留下」处理——偏好被误判成事件（早早删掉）的代价更高。
 */
export function classifyRetention(entry: IndexEntry): RetentionClass {
  if (entry.pin) return 'sticky';
  const rawTags = entry.tags ?? [];
  if (rawTags.length === 0) return 'normal';
  const explicit = new Set<RetentionClass>();
  const normalized: string[] = [];
  for (const raw of rawTags) {
    const category = explicitCategoryTag(raw);
    if (category !== null)
      explicit.add(category);
    const tag = normalizeRetentionTag(raw);
    if (tag !== '')
      normalized.push(tag);
  }
  if (explicit.has('sticky')) return 'sticky';
  if (explicit.has('preference')) return 'preference';
  if (normalized.some(tag => PREFERENCE_TAGS.includes(tag) || matchesPreferenceTag(tag))) return 'preference';
  if (explicit.has('ephemeral')) return 'ephemeral';
  if (normalized.some(tag => EPHEMERAL_TAGS.includes(tag))) return 'ephemeral';
  return 'normal';
}

/** 该条目的半衰期倍率（sticky 4 / preference 2.5 / normal 1 / ephemeral 0.5）。 */
export function retentionMultiplier(entry: IndexEntry): number {
  return RETENTION_MULTIPLIERS[classifyRetention(entry)];
}

export interface DecayPolicy {
  evaluate(entry: IndexEntry, now: UtcInstant): {
    readonly strength: number;
    readonly effectiveAgeHours: number;
    /** lastReinforcedAt 晚于 now（时钟回拨 / 外部导入 / 命中晚于采样）时为 true，强度按 0 龄计算。 */
    readonly clamped: boolean;
  };
}

export function createDecayPolicy(config: MemoryConfig = DEFAULT_CONFIG): DecayPolicy {
  const resolved = resolveConfig(config);
  return {
    evaluate(entry, now) {
      if (!Number.isSafeInteger(entry.rep) || entry.rep < 0) {
        throw new RangeError('rep 必须为非负安全整数');
      }
      const ageHours = elapsedHours(now, entry.lastReinforcedAt);
      // 未来时间戳（时钟回拨、导入的外部库、被恢复的旧备份、命中晚于 now）
      // 不能让整条召回链路抛错：钳到 0（视为「刚刚强化」），只记一条可观测的标记。
      const clamped = ageHours < 0;
      const effectiveAge = clamped ? 0 : ageHours;
      const repetitions = Math.min(entry.rep, resolved.rep_cap);
      // 复习增益（次线性）+ 类型保留期，两者都是「把年龄折算小」，等效于拉长半衰期。
      const multiplier = (1 + Math.log2(1 + repetitions)) * retentionMultiplier(entry);
      const effectiveAgeHours = effectiveAge / multiplier;
      return {
        strength: 2 ** (-effectiveAgeHours / resolved.decay_half_life_hours),
        effectiveAgeHours,
        clamped,
      };
    },
  };
}
