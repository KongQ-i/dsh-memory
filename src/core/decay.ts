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

/** 长期有效：习惯、约定、口径类。 */
const PREFERENCE_TAGS = ['偏好', '习惯', '约定', '规范', '禁忌', '称呼', '风格', '口径', '规则', '标准', '身份'];

/** 一次性事件：装了什么、发了哪个版本。过期即无用。 */
const EPHEMERAL_TAGS = ['版本', '发布', '打包', '安装', '构建', '日志', '测试', '临时', '本次', '迁移'];

/**
 * 按条目已有字段（pin / tags）判定保留期类型；不新增存储列。
 *
 * 判定顺序：置顶 > 偏好 > 事件 > 普通。
 * 同时命中两类词时按「更该留下」处理——偏好类误判成事件（早早删掉）的代价更高。
 */
export function classifyRetention(entry: IndexEntry): RetentionClass {
  if (entry.pin) return 'sticky';
  const tags = (entry.tags ?? []).map(tag => String(tag).trim().toLowerCase()).filter(tag => tag !== '');
  if (tags.length === 0) return 'normal';
  if (PREFERENCE_TAGS.some(word => tags.some(tag => tag.includes(word)))) return 'preference';
  if (EPHEMERAL_TAGS.some(word => tags.some(tag => tag.includes(word)))) return 'ephemeral';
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
