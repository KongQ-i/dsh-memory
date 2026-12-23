/**
 * 有目的的两段式联想召回 —— 第一段核心（2.6.0）。
 *
 * 职责（纯函数为主，不读文件、不联网、不改入参）：
 * 1. 目的判定 / 门控 `classifyRecallIntent`：模型接手前看当前真实用户消息与真实历史，
 *    判定是否需要回忆及目的（身份/称呼/偏好/禁忌、约定/规则/工作方式/质量、项目现状/
 *    决策/路径/配置、踩坑经验/已验证方法、明确历史查询、当前任务续接、一般知识主题）。
 *    寒暄、纯执行命令、无记忆需求场景 → need=false（不检索、注入 0 条、带理由）。
 *    宁缺毋滥：这里只拦明确不需要回忆的；是否强关联由 `selectAssociativeRecall` 的
 *    置信门控决定（边缘候选一律不自动注入）。
 * 2. 确定性候选来自 `selectRecall`（R1–R9 的资格线、MMR、当前/历史分层全部沿用，不在本文件
 *    重写或放宽）；本文件只在其上做证据/衰减/置顶校准、可选本地向量增强、近重复与新旧
 *    冲突处理、置信度与必保项判定。
 * 3. 第一段轻量联想卡的档位预算与溢出线索 `planAssociativeInjection`：
 *    常态 ≤3 条/约 800、证据强且多条高相关 ≤5 条/约 1200、综合/高风险/多条必保 ≤8 条/
 *    约 2400、3000（config.inject_max_tokens）仅最后硬顶；先预留必保项再按边际价值/成本
 *    补位；必保项可只为核心升到安全顶；仍放不下保留最紧凑线索（deepRead）或明确写出
 *    “另有 N 条高置信相关记忆未展开，可用 memory_recall 按目的继续读取”，绝不静默丢、
 *    绝不返回空或换无关短条。
 *
 * 接线：
 * - `createFileRecall` 调 `selectAssociativeRecall`，把返回的 `AssociativeSelection` 通过
 *   `attachAssociativeOutcome(matches, selection)` 挂在返回的普通数组上（普通数组仍与
 *   `selectRecall` 同序同分、条目仍是 8 个 RecallMatch 字段，兼容既有工具/适配器测试）。
 * - `harness` 在启用 associative 时读 `getAssociativeOutcome(matches)`，无元数据时用
 *   `selectAssociativeFromMatches` 对普通候选做同样的门控，再调 `planAssociativeInjection`。
 */
import { DEFAULT_CONFIG } from '../config.ts';
import type { MemoryConfig } from '../config.ts';
import type { IndexEntry, MatchKind, RecallResult, UtcInstant, Zone } from '../contracts.ts';
import { countTokens } from '../storage/tokens.ts';
import { defaultSemanticQuery } from './associative-semantic.ts';
import type { SemanticQueryFn, SemanticQuerySignal } from './associative-semantic.ts';
import { similarityTokens } from './consolidate.ts';
import { classifyContinuation } from './continuation.ts';
import { createDecayPolicy } from './decay.ts';
import type { DecayPolicy } from './decay.ts';
import { selectRecall } from './ranking.ts';
import type { RecallHistoryItem, RecallTextQuery } from './ranking.ts';

export { resetAssociativeSemanticBridge } from './associative-semantic.ts';
export type { SemanticCandidateSignal, SemanticQueryFn, SemanticQuerySignal } from './associative-semantic.ts';

// ================================================================ 预算常量（与 COORDINATION / PLAN 4.1、4.2 对齐）

export type InjectionTier = 'normal' | 'strong' | 'comprehensive' | 'safe';

export interface TierBudget {
  readonly rows: number;
  readonly tokens: number;
}

/**
 * 第一段自动注入档位：normal 3/800、strong 5/1200、comprehensive 8/2400；
 * safe 只在必保项超出当前档位但仍能放进安全顶时启用，仍受 8 行上限约束。
 * 最终硬顶 = `config.inject_max_tokens`（默认 3000）。
 */
export const ASSOCIATIVE_BUDGETS: Readonly<Record<InjectionTier, TierBudget>> = Object.freeze({
  normal: Object.freeze({ rows: 3, tokens: 800 }),
  strong: Object.freeze({ rows: 5, tokens: 1200 }),
  comprehensive: Object.freeze({ rows: 8, tokens: 2400 }),
  safe: Object.freeze({ rows: 8, tokens: 3000 }),
});

/** 3000 只作最后安全阀；config.inject_max_tokens 的默认值就是它。 */
export const ASSOCIATIVE_HARD_CAP_TOKENS = 3000;

/**
 * 第二段工具渐进 + 弹性预算（供 tools 侧接线时共用同一组数值；本文件不实现工具）。
 * memory_recall：默认 3 条/800，标准 8 条/1500，弹性 12 条/2400；memory_read_entry：
 * 默认 1200，标准 4800，弹性 9600（均为整条输出合计估算 Token）。
 */
export const TOOL_TOKEN_BUDGETS = Object.freeze({
  recall: Object.freeze({
    defaultRows: 3, defaultTokens: 800,
    standardRows: 8, standardTokens: 1500,
    elasticRows: 12, elasticTokens: 2400,
  }),
  read: Object.freeze({
    defaultTokens: 1200, standardTokens: 4800, elasticTokens: 9600,
  }),
});

/** 估算辅助：与自动注入记账同一口径（storage/tokens.ts 的 countTokens）。 */
export function estimateMemoryTokens(text: string): number {
  return countTokens(typeof text === 'string' ? text : String(text));
}

/** 溢出提示固定文案（harness 的注入块与测试共用）。N = 未展开的高置信条目数。 */
export function overflowHint(count: number): string {
  return `另有 ${count} 条高置信相关记忆未展开，可用 memory_recall 按目的继续读取。`;
}

// ================================================================ 类型

export type RecallPurpose =
  | 'identity' | 'agreement' | 'project' | 'experience'
  | 'history' | 'continuation' | 'knowledge';

export type SkipReason =
  | 'empty' | 'greeting_or_smalltalk' | 'continuation_without_history'
  | 'pure_execution_command' | 'no_memory_need';

export interface RecallIntentDecision {
  readonly need: boolean;
  readonly purpose: RecallPurpose | 'none';
  /** 是否需要改用更宽的证据门（明确问历史/回忆）——冷区/衰减旧事只在这种情况下自动冒头。 */
  readonly explicitHistory: boolean;
  /** 当前句剥离填充后是否只是承接/指代（沿用 recall-core 的保守分层）。 */
  readonly continuation: boolean;
  /** 是否有明确的记忆/历史线索（不只是普通主题词）。 */
  readonly strong: boolean;
  readonly reason: string;
  readonly signals: readonly string[];
}

export interface RecallIntentInput {
  readonly current: readonly string[];
  readonly history?: readonly (string | RecallHistoryItem)[];
}

export type AssociativeConfidence = 'high' | 'medium' | 'low';

export interface AssociativeEvidence {
  /** selectRecall 给出的原始 score（时间因子已计入；仅语义候选为 0）。 */
  readonly deterministic: number;
  /** score 相对 recall_threshold 的倍数（续聊按历史有效权重折算；封顶 9.99）。 */
  readonly ratio: number;
  readonly match: MatchKind | null;
  /** 原始余弦相似度（0..1）；不可用或未命中为 null。 */
  readonly semantic: number | null;
  readonly pinned: boolean;
  readonly zone: Zone;
  readonly strength: number;
  readonly rep: number;
  readonly named: boolean;
  readonly distinctive: number;
  readonly lastReinforcedMs: number;
  readonly reason: string;
}

export interface AssociativeCandidate extends RecallResult {
  readonly clue: 'strong' | 'normal';
  readonly confidence: AssociativeConfidence;
  /** 语义信号是否实际参与了该候选的入选/提分。 */
  readonly semantic: boolean;
  readonly provenance: 'deterministic' | 'hybrid' | 'semantic';
  readonly priority: number;
  readonly evidence: AssociativeEvidence;
}

export interface GatedCandidate {
  readonly id: string;
  readonly confidence: AssociativeConfidence;
  readonly reason: string;
  readonly score: number;
  readonly semantic: number | null;
}

export interface DroppedCandidate {
  readonly id: string;
  readonly reason: 'duplicate-id' | 'duplicate' | 'superseded';
  readonly keptId: string;
}

export interface SemanticReport {
  readonly attempted: boolean;
  readonly available: boolean;
  readonly degraded?: string;
  readonly returned: number;
  readonly considered: number;
  readonly durationMs?: number;
}

export interface AssociativeSelection {
  readonly intent: RecallIntentDecision;
  readonly focusedQuery: string;
  readonly semantic: SemanticReport;
  /** 确定性候选按 selectRecall 原序（原分/原 match 不变），末尾追加语义独有候选。 */
  readonly matches: readonly AssociativeCandidate[];
  /** 高置信、已去重/处理新旧冲突、按优先级排序（第一段自动注入只从这里取）。 */
  readonly high: readonly AssociativeCandidate[];
  readonly gated: readonly GatedCandidate[];
  readonly dropped: readonly DroppedCandidate[];
  readonly mustKeepIds: readonly string[];
}

export interface SemanticThresholds {
  /** 低于它忽略语义信号。 */
  readonly floor: number;
  /** 边界确定性证据 + 语义佐证可升为高置信。 */
  readonly corroborate: number;
  /** 强语义佐证。 */
  readonly strong: number;
  /** 语义独有候选（仍需词面佐证 + 活跃高强度/置顶）的候选线。 */
  readonly anchor: number;
}

/** 余弦相似度校准阈值（按真实固定集 + bge-m3-int8 校准；均可用 options 覆盖）。 */
export const DEFAULT_SEMANTIC_THRESHOLDS: SemanticThresholds = Object.freeze({
  floor: 0.4, corroborate: 0.48, strong: 0.66, anchor: 0.53,
});

export interface AssociativeRecallOptions {
  /** 语义端口；传 null 或 semanticEnabled=false 可禁用；默认 defaultSemanticQuery（模块缺失自动降级）。 */
  readonly semantic?: SemanticQueryFn | null;
  readonly semanticEnabled?: boolean;
  readonly semanticTimeoutMs?: number;
  readonly semanticThresholds?: Partial<SemanticThresholds>;
  readonly signal?: AbortSignal;
  /** 允许测试注入时钟；默认 Date.now。 */
  readonly nowMs?: () => number;
}

export interface NormalizedAssociativeQuery {
  readonly current: readonly string[];
  readonly history: readonly RecallHistoryItem[];
}

// ================================================================ 目的判定 / 门控

const GREETING_ONLY = /^(?:(?:你好|您好|嗨|哈喽|hi|hello|hey|嘿|早安|早上好|上午好|中午好|下午好|晚上好|晚安|早|在吗|在不在|在么|谢谢|多谢|感谢|辛苦了|辛苦|好的|好吧|好嘞|好|嗯嗯|嗯|哦哦|哦|ok|okay|收到|明白|知道了|了解|哈哈+|hhh+|233+|666+|赞|很棒|厉害|牛|再见|拜拜|bye|没事|不用了|不必了|行|可以|对的|是的|没错|欢迎|请多关照)[\s!！。.,，~～?？、…呀啊哇哦嘛呢哈啦咯哟呐]*)+$/iu;

const ARITHMETIC_ONLY = /^[\d\s+\-*/()（）.=＝?？几多少等于]+$/u;

const WEATHER_TIME_ONLY = /^(?:请问)?(?:今天|明天|后天|现在|目前)?(?:的)?(?:天气|气温|几号|几点了|几点|星期几|周几|日期|时间)(?:怎么样|如何|是多少|是几号|呢|了)?[?？!！。.\s]*$/u;

const ENTERTAINMENT_ONLY = /^(?:给我|来|讲|说|写|唱|整)(?:个|一个|首|一首|段|句)?(?:笑话|故事|诗|歌词|歌|段子|相声)(?:吧|呗|听听)?[?？!！。.\s]*$/u;

const TRANSLATE_ONLY = /^(?:请|麻烦|帮我|帮忙)?\s*(?:把|将)?.*(?:翻译成|翻译为|译成|译为)/u;

/** 纯执行命令前缀（无记忆线索/领域锚点时跳过）。 */
const EXECUTION_PREFIX = /^(?:请|麻烦你?|帮我|帮忙|请你?)?\s*(?:执行|运行|跑一下|跑|打开|关闭|启动|停止|重启|列出|查看|显示|打印|输出|计算|翻译|格式化|编译|构建|安装|卸载|更新|升级|重装|测试|下载|上传|复制|移动|删除|清空|创建|新建|写一个|写个|写一段|生成|实现|修改|改成|转换|统计|排序一下|做一下|处理一下|检查一下|查一下|看一下|搜一下|找一下)/u;

/** “把 X 格式化/翻译/转换…”类纯操作命令（没有记忆/历史线索时跳过）。 */
const EXECUTION_BA_PREFIX = /^把.*?(?:格式化|翻译|转换|压缩|解压|删除|复制|移动|重命名|合并|拆开|算一下|改写成)/u;

const CLI_PREFIX = /^(?:git|npm|pnpm|yarn|node|python|pip|ls|dir|cd|cat|type|echo|curl|wget|mkdir|rm|cp|mv|docker|kubectl|tsc|code|powershell|pwsh|cmd)\b/iu;
/** 「全部升级」「一起更新」等群体操作指令：不是回忆请求。 */
const ALL_MAINTENANCE_RE = /^(?:全部|全都|都|一起)\s*(?:升级|更新|重装|卸载|安装|删除|清空|重启|下载)/u;
/** 单个 CLI 子命令/斜杠命令样式（如 dsh-purge），不是自然语言回忆请求。 */
const CLI_SLUG_RE = /^[a-z][a-z0-9]*(?:[-_:][a-z0-9]+)+[!！。.\s]*$/u;
/** 对运行环境的直接可用性检查（git/网络连接/端口等）不需要回忆。 */
const ENV_PROBE_RE = /^检查(?:一下)?\s*(?:(?:git|github)(?:仓库)?|网络|连接|环境|服务|端口|仓库)(?:是否|是不是|有没有)?(?:可用|正常|联通|连通|通)/iu;

/** 明确的历史/回忆线索（可放宽冷区限制）。 */
const HISTORY_QUERY_RE = /(?:还记得|记不记得|记得吗|记得么|你记得|还记着|想起来|回忆(?:一下|起)?|历史(?:记录|消息|对话)?|上次(?:说|聊|提|问|做|讲|给|告诉|你|定|约定)?|之前(?:说过|提过|聊过|告诉过|给我|让我|我们|问过|定过|约定过|讲过|做过|定|约定|说好|讲好|定好|定的|约定的|说的)|以前(?:说过|提过|聊过|告诉过|怎么|是|做过|约定|定的)|曾经(?:说|提|聊|问|做)|那次|当时(?:说|提|聊|定|约定)|翻一下|往前(?:查|翻|找))/u;
const HISTORY_QUERY_RE_EN = /\b(?:do you remember|remember when|remember what|last time|previously|what did we|what did you say)\b/iu;

const IDENTITY_RE = /(?:我是谁|我叫什么|我的名字|我的身份|你叫我|称呼我|叫我什么|叫我|我喜欢|我不喜欢|我讨厌|我偏好|我习惯|我忌口|我的(?:偏好|习惯|喜好|爱好|禁忌|风格|称呼|名字|身份|口味|时区|语言|生日)|关于我|记住我|了解我|who am i|my name|my preference|call me)/iu;

const AGREEMENT_RE = /(?:约定|规则|规范|口径|标准|原则|禁忌|不能做|不要做|禁止|必须|一律|以后都|以后你|每次都要|工作方式|工作习惯|质量要求|质量|照旧|老规矩|老样子|按惯例|惯例|偏好|习惯|风格|不许|不准|要求|规定)/u;

const EXPERIENCE_RE = /(?:踩坑|踩过|遇到的?问题|遇到过|经验|教训|之前怎么|上次怎么|当时怎么|验证过|试过|有效|可行|方法|解决过|根因|问题出在|为什么(?:会|总是|之前)|怎么做|如何做|怎么弄|怎么处理|怎么解决|怎么配置|怎么设置|怎么修|怎么改)/u;

const PROJECT_ANCHOR_RE = /(?:项目|决策|计划|方案|进展|现状|做到哪|做到哪了|路径|目录|配置|版本|部署|发布|上线|回滚|备份|恢复|回收站|迁移|端口|参数|环境|仓库|依赖|架构|设计|接口|数据库|表结构|脚本|修复|排查|缺陷|bug|测试|验证|安装|卸载|dsh|memory|embedding|向量|模型|召回|排序|提取|归档|插件|评分|阈值|词表|权重|正则|记忆库|embedding|代理|网络|客户端|节点|分流|Clash|TUN|DNS)/iu;

/** 领域锚点：只在“命令是否纯执行”的豁免判断与目的分类里使用，不参与资格线。 */
const DOMAIN_ANCHOR_RE = /(?:记忆|回忆|记住|记得|忘了|忘记|偏好|喜好|习惯|禁忌|称呼|身份|约定|规则|规范|口径|标准|流程|原则|工作方式|质量|项目|计划|方案|决策|决定|进展|现状|做到哪|路径|目录|配置|版本|部署|安装|发布|上线|回滚|备份|恢复|回收站|迁移|端口|参数|环境|仓库|依赖|架构|设计|接口|数据库|表结构|脚本|测试|修复|排查|缺陷|bug|问题|踩坑|经验|教训|方法|验证|dsh|memory|embedding|向量|模型|召回|排序|提取|归档|插件|评分|阈值|词表|权重|正则|记忆库|代理|网络|客户端|节点|分流|Clash|TUN|DNS|界面|配色|颜色|色值|主题|字体|字号|布局|圆角|边框)/iu;

const MEMORY_CUE_RE = /(?:之前|以前|上次|刚才|前面|上面|说过|提过|聊过|讲过|告诉过|约定过|定过|记得|还记得|记不记得|想起来|回忆|历史|过去|当时的|那次|那时|我们(?:的|定|约定|说好)|你(?:答应|说|保证|承诺)|用户的?偏好|记住过|记过)/u;

function compactAlnum(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function hasLetterOrNumber(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function pushSignal(target: string[], value: string): void {
  if (!target.includes(value) && target.length < 8)
    target.push(value);
}

/**
 * 目的判定 / 门控。只看当前真实用户文本与真实历史文本；纯确定性、无副作用。
 * 返回 need=false 时 harness 不检索、不注入，reason 即跳过原因码。
 */
export function classifyRecallIntent(input: RecallIntentInput): RecallIntentDecision {
  const current = Array.isArray(input.current)
    ? input.current.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : [];
  const history = Array.isArray(input.history) ? input.history : [];
  const text = current.join('\n').trim();
  const lowered = text.toLowerCase();
  const signals: string[] = [];

  const skip = (reason: SkipReason): RecallIntentDecision => ({
    need: false, purpose: 'none', explicitHistory: false, continuation: false, strong: false, reason, signals,
  });

  if (text === '' || !hasLetterOrNumber(text))
    return skip('empty');
  if (GREETING_ONLY.test(text))
    return skip('greeting_or_smalltalk');
  if (ARITHMETIC_ONLY.test(text) || WEATHER_TIME_ONLY.test(text) || ENTERTAINMENT_ONLY.test(text))
    return skip('no_memory_need');

  // R1/R2 的保守分层：只有剥完填充词确实什么都不剩才算承接/指代；有新主题绝不补历史。
  const continuationClass = classifyContinuation(current);
  const continuation = continuationClass.kind === 'continuation';
  if (continuation) {
    if (history.length === 0)
      return skip('continuation_without_history');
    pushSignal(signals, 'continuation');
    return {
      need: true, purpose: 'continuation', explicitHistory: false, continuation: true, strong: true,
      reason: 'continuation_with_history', signals,
    };
  }

  const explicitHistory = HISTORY_QUERY_RE.test(text) || HISTORY_QUERY_RE_EN.test(text);
  if (explicitHistory)
    pushSignal(signals, 'history-query');

  let purpose: RecallPurpose = 'knowledge';
  if (IDENTITY_RE.test(text)) {
    purpose = 'identity';
    pushSignal(signals, 'identity');
  }
  else if (AGREEMENT_RE.test(text)) {
    purpose = 'agreement';
    pushSignal(signals, 'agreement');
  }
  else if (EXPERIENCE_RE.test(text)) {
    purpose = 'experience';
    pushSignal(signals, 'experience');
  }
  else if (PROJECT_ANCHOR_RE.test(text)) {
    purpose = 'project';
    pushSignal(signals, 'project');
  }
  else if (DOMAIN_ANCHOR_RE.test(text)) {
    purpose = 'project';
    pushSignal(signals, 'domain');
  }

  const memoryCue = MEMORY_CUE_RE.test(text);
  const configIdentifier = /[a-z][a-z0-9]*_[a-z0-9_]+/i.test(text);
  const domainAnchor = DOMAIN_ANCHOR_RE.test(text) || configIdentifier;
  const strong = explicitHistory || memoryCue || purpose === 'identity' || purpose === 'agreement'
    || purpose === 'experience' || signals.includes('domain');

  // 明确的历史/回忆/身份/约定/经验线索优先于“看起来像命令”；其余纯执行命令不检索。
  // 注意：领域锚点（如“测试/发布/排序”）不豁免纯执行命令——否则“运行测试”“帮我写一个冒泡排序”
  // 都会被当成项目查询；只有真正的记忆/历史线索才豁免。
  const explicitPurpose = explicitHistory || memoryCue || purpose === 'identity' || purpose === 'agreement' || purpose === 'experience';
  if (!explicitPurpose) {
    const trimmedLower = lowered.trim();
    const pureCommand = TRANSLATE_ONLY.test(text)
      || EXECUTION_PREFIX.test(lowered)
      || EXECUTION_BA_PREFIX.test(lowered)
      || CLI_PREFIX.test(trimmedLower)
      || CLI_SLUG_RE.test(trimmedLower)
      || ALL_MAINTENANCE_RE.test(trimmedLower)
      || ENV_PROBE_RE.test(text.trim());
    if (pureCommand) {
      pushSignal(signals, 'execution-command');
      return skip('pure_execution_command');
    }
  }

  // Precision-first：没有明确记忆目的/历史线索/领域锚点的闲聊、新话题和泛泛对话默认不回忆。
  // 即使残留内容非空，也不把泛化聊天误判为知识检索。
  if (!explicitPurpose && !domainAnchor)
    return skip('no_memory_need');

  const reason = explicitHistory ? 'explicit_history' : purpose !== 'knowledge' ? `intent_${purpose}` : 'topic_query';
  return {
    need: true, purpose, explicitHistory, continuation: false, strong, reason, signals,
  };
}

// ================================================================ 查询归一化 / 聚焦查询

function toHistoryItems(raw: readonly (string | RecallHistoryItem)[] | undefined): RecallHistoryItem[] {
  if (!Array.isArray(raw))
    return [];
  const out: RecallHistoryItem[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim() !== '')
        out.push({ text: item });
      continue;
    }
    if (item === null || typeof item !== 'object')
      continue;
    if (typeof item.text !== 'string' || item.text.trim() === '')
      continue;
    if (typeof item.weight === 'number' && Number.isFinite(item.weight))
      out.push({ text: item.text, weight: item.weight });
    else
      out.push({ text: item.text });
  }
  return out;
}

function normalizeAssociativeQuery(query: RecallTextQuery | string): NormalizedAssociativeQuery {
  if (typeof query === 'string')
    return { current: query.trim() === '' ? [] : [query], history: [] };
  if (query === null || typeof query !== 'object')
    return { current: [], history: [] };
  const rawCurrent: readonly unknown[] = typeof query.current === 'string'
    ? [query.current]
    : Array.isArray(query.current) ? query.current : [];
  const current = rawCurrent.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
  return { current, history: toHistoryItems(query.history) };
}

function historyWeightOf(item: RecallHistoryItem): number {
  return typeof item.weight === 'number' && Number.isFinite(item.weight)
    ? Math.min(1, Math.max(0, item.weight))
    : 0.5;
}

/** 续聊时取上一轮真实用户主题（权重最高且最近的用户段）；其余情况只用当前问题。 */
function lastUserTopic(history: readonly RecallHistoryItem[]): string | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index]!;
    if (historyWeightOf(item) >= 0.45 && item.text.trim() !== '')
      return item.text;
  }
  let best: RecallHistoryItem | null = null;
  let bestWeight = -1;
  for (const item of history) {
    const weight = historyWeightOf(item);
    if (weight > bestWeight) {
      best = item;
      bestWeight = weight;
    }
  }
  return best === null ? null : best.text;
}

/** 首尾保留式截断（语义查询只需最小主题，不把整段历史拼进去）。 */
function compactFocus(text: string, cap: number): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (trimmed.length <= cap)
    return trimmed;
  const marker = '…';
  const budget = cap - marker.length;
  const head = Math.floor(budget * 0.65);
  const tail = budget - head;
  return `${trimmed.slice(0, head)}${marker}${trimmed.slice(trimmed.length - tail)}`;
}

/**
 * 有目的的短查询：只取当前问题；只有纯承接/指代才补上一轮最小主题。
 * 不拼接整段对话、不把多轮历史混进语义查询。
 */
export function buildAssociativeFocus(
  query: { readonly current: string | readonly string[]; readonly history?: readonly (string | RecallHistoryItem)[] },
  intent: RecallIntentDecision,
  cap: number = 280,
): { readonly text: string; readonly source: 'current' | 'continuation' } {
  const current = typeof query.current === 'string' ? [query.current] : query.current;
  const history = toHistoryItems(query.history);
  const currentText = current.join('\n');
  if (intent.continuation || (intent.purpose === 'continuation' && currentText.trim() === '')) {
    const previous = lastUserTopic(history);
    if (previous !== null) {
      // 纯承接句本身没有实义（继续/那个/按计划），语义主题只取上一轮最小主题。
      return { text: compactFocus(previous, cap), source: 'continuation' };
    }
  }
  return { text: compactFocus(currentText, cap), source: 'current' };
}

// ================================================================ 置信度 / 优先级

const HISTORY_EFFECTIVE_WEIGHT = 0.45;
const MIN_ACTIVE_STRENGTH = 0.35;
const MIN_NAMED_STRENGTH = 0.2;
const DECAYED_STRENGTH = 0.3;
const EXACT_MIN_STRENGTH_FOR_HIGH = 0.35;
/** 明显衰减的冷区旧事不自动冒头；冷区但强度仍高（≥0.6，通常近期被强化）按正常证据评估。 */
const FADED_MIN_STRENGTH = 0.6;
/** 语义独有候选需要的活跃强度（衰减明显的一律不自动冒头）。 */
const SEMANTIC_MIN_STRENGTH = 0.55;
/** 普通自动联想的 high 上限：常态/强档最多 5 条（综合/高风险请求放宽到 8）。 */
export const ASSOCIATIVE_HIGH_CAP = 5;
export const ASSOCIATIVE_HIGH_CAP_COMPREHENSIVE = 8;
/** 语义独有候选在自动联想中的上限（避免向量通道喧宾夺主）。 */
export const SEMANTIC_ONLY_HIGH_LIMIT = 2;

const CORE_PREFERENCE_TAGS: readonly string[] = [
  '偏好', '习惯', '约定', '规范', '禁忌', '称呼', '身份', '风格', '口径', '规则',
  '原则', '标准', '要求', '工作方式', '质量', '长期', '回复语言', '语言',
];

const DECISION_RE = /(?:决定|决策|定了|选定|采用|改为|结论|方案|最终|约定为|统一用|统一为)/u;

/** 摘要/追问里不具区分度的通用词：不算“独有实体/关键词”。 */
const GENERIC_EVIDENCE_TOKENS: ReadonlySet<string> = new Set([
  '记忆', '插件', '项目', '问题', '现在', '之前', '上次', '可以', '帮我', '一下', '什么', '怎么',
  '这个', '那个', '我们', '你们', '需要', '应该', '已经', '还是', '或者', '然后', '因为', '所以',
  '如果', '但是', '如何', '为什么', '告诉我', '检查', '查看', '继续', '进行', '使用', '方式',
  '方法', '要求', '相关', '内容', '情况', '时候', '一个', '一种', '没有', '不是', '就是', '这样',
  '那样', '这些', '那些', '以及', '关于', '对于', '这里', '那里', '可能', '其实', '比较', '非常',
  '知道', '觉得', '希望', '帮忙', '麻烦', '请问', '谢谢', '你好', '现在', '今天', '明天', '昨天',
  '处理', '完成', '开始', '出现', '发现', '提供', '支持', '包括', '通过', '根据', '按照', '为了',
  'memory', 'recall', 'dsh', 'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will',
  '所有', '全部', '功能', '告诉', '出来', '列举', '对应', '以及', '是不是', '正常', '运行',
]);

/** 非实义词边界字符：切掉「的记 / 用的 / 件的」这类跨词碎片，提高区分度词重叠的信噪比。 */
const EDGE_FUNCTION_CHARS = '的了吗呢吧啊呀哦嗯着过们这那哪谁么之其此地得与和及或在有是我你他她它就都也很更最又再还只不没无会把被让给对到从向';

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** 查询里的“有区分度”词：去掉通用词后的 CJK 二元组 / 拉丁词（≥4 或非通用 ≥3）。 */
function distinctiveQueryTokens(text: string): Set<string> {
  const set = new Set<string>();
  const edge = new RegExp(`^[${EDGE_FUNCTION_CHARS}]+|[${EDGE_FUNCTION_CHARS}]+$`, 'gu');
  for (const rawToken of similarityTokens(text)) {
    let token = rawToken;
    if (/^[\u3400-\u9fff]+$/u.test(token)) {
      token = token.replace(edge, '');
      if ([...token].length < 2)
        continue;
    }
    if (GENERIC_EVIDENCE_TOKENS.has(token))
      continue;
    if (/^[a-z0-9]+$/.test(token)) {
      if (token.length >= 4)
        set.add(token);
      continue;
    }
    if (token.length >= 2)
      set.add(token);
  }
  return set;
}

function entryTokensOf(candidate: Pick<RecallResult, 'topic' | 'summary' | 'tags'>): Set<string> {
  const set = new Set<string>();
  for (const token of similarityTokens(candidate.topic))
    set.add(token);
  for (const token of similarityTokens(candidate.summary))
    set.add(token);
  for (const tag of Array.isArray(candidate.tags) ? candidate.tags : []) {
    for (const token of similarityTokens(tag))
      set.add(token);
    const lowered = String(tag).trim().toLowerCase();
    if (lowered !== '')
      set.add(lowered);
  }
  return set;
}

function countDistinctiveOverlap(queryTokens: ReadonlySet<string>, candidate: Pick<RecallResult, 'topic' | 'summary' | 'tags'>): number {
  if (queryTokens.size === 0)
    return 0;
  const entryTokens = entryTokensOf(candidate);
  let hit = 0;
  for (const token of queryTokens) {
    if (entryTokens.has(token))
      hit += 1;
  }
  return hit;
}

/** 用户问题是否直接点名了这条记忆（主题/标签短语原样出现）。 */
function isNamedInText(candidate: Pick<RecallResult, 'topic' | 'summary' | 'tags'>, textCompact: string, _strength: number, _pinned: boolean): boolean {
  if (textCompact === '')
    return false;
  const topicCompact = compactAlnum(candidate.topic);
  if (topicCompact.length >= 2 && textCompact.includes(topicCompact))
    return true;
  // 标签子串（如 Magpie / 思考 / 功能）容易被同名或泛词误触发，不再单独构成“点名”。
  // 只有完整主题被用户原话提到才算 named；标签/前缀证据由独立打分阈值处理。
  return false;
}

interface JudgeInput {
  readonly match: MatchKind | null;
  readonly ratio: number;
  readonly strength: number;
  readonly zone: Zone;
  readonly pinned: boolean;
  readonly named: boolean;
  readonly distinctive: number;
  readonly rep: number;
  readonly intent: RecallIntentDecision;
  readonly semantic: number | null;
  readonly thresholds: SemanticThresholds;
}

/**
 * 确定性候选的置信判定。
 * - high = 强关联、活跃、可自动浮现（第一段只注入 high）；
 * - medium = 合格但边缘/衰减/证据不足 → 不自动注入（可留给第二段工具深读）。
 */
export function judgeDeterministicConfidence(input: JudgeInput): { readonly confidence: AssociativeConfidence; readonly reason: string; readonly semanticUsed: boolean } {
  const { match, ratio, strength, zone, pinned, named, distinctive, intent, semantic, thresholds } = input;
  const continuation = intent.continuation;
  const explicitHistory = intent.explicitHistory;

  const matchKind: MatchKind = match ?? 'summary';
  const semCorr = semantic !== null && semantic >= thresholds.corroborate;
  const semStrong = semantic !== null && semantic >= thresholds.strong;
  const faded = zone === 'faded';

  if (!explicitHistory) {
    if (faded && strength < FADED_MIN_STRENGTH)
      return { confidence: 'medium', reason: 'faded-zone', semanticUsed: false };
    if (strength < DECAYED_STRENGTH && !(pinned && strength >= 0.2) && !(named && strength >= MIN_NAMED_STRENGTH))
      return { confidence: 'medium', reason: 'decayed', semanticUsed: false };
  }
  // 明确问历史/回忆时允许冷区旧事浮出（仍须通过 ranking 的确定性资格线）；
  // 非历史查询的冷区/明显衰减旧事一律不自动冒头（除非后续显式点名/工具深读）。

  if (matchKind === 'exact') {
    if (explicitHistory) {
      if (named || ratio >= 0.8 || semCorr)
        return { confidence: 'high', reason: semCorr ? 'exact-historical+semantic' : 'exact-historical', semanticUsed: semCorr };
      return { confidence: 'medium', reason: 'exact-historical-weak', semanticUsed: false };
    }
    if (named && strength >= 0.45)
      return { confidence: 'high', reason: semCorr ? 'exact+semantic' : 'exact-anchor', semanticUsed: semCorr };
    if (pinned && (ratio >= 1.5 || (ratio >= 1.25 && distinctive >= 1)))
      return { confidence: 'high', reason: 'exact-pinned-anchor', semanticUsed: semCorr };
    if (ratio >= 1.3)
      return { confidence: 'high', reason: semCorr ? 'exact-strong+semantic' : 'exact-strong', semanticUsed: semCorr };
    if (ratio >= 1.05 && distinctive >= 1 && strength >= EXACT_MIN_STRENGTH_FOR_HIGH)
      return { confidence: 'high', reason: semCorr ? 'exact-distinctive+semantic' : 'exact-distinctive', semanticUsed: semCorr };
    return { confidence: 'medium', reason: 'exact-low-strength', semanticUsed: false };
  }

  if (matchKind === 'prefix') {
    if (explicitHistory) {
      if (named || ratio >= 1.0 || (semCorr && ratio >= 0.85))
        return { confidence: 'high', reason: semCorr ? 'prefix-historical+semantic' : 'prefix-historical', semanticUsed: semCorr };
      return { confidence: 'medium', reason: 'prefix-historical-weak', semanticUsed: false };
    }
    if (named && ratio >= 0.8)
      return { confidence: 'high', reason: semCorr ? 'named-prefix+semantic' : 'named-prefix', semanticUsed: semCorr };
    if (pinned && (ratio >= 1.5 || (ratio >= 1.25 && (distinctive >= 1 || strength >= 0.7))))
      return { confidence: 'high', reason: semCorr ? 'pinned-prefix+semantic' : 'pinned-prefix', semanticUsed: semCorr };
    if (!continuation && ratio >= 1.3 && (distinctive >= 1 || ratio >= 1.8) && strength >= MIN_ACTIVE_STRENGTH)
      return { confidence: 'high', reason: semCorr ? 'prefix-strong+semantic' : 'prefix-strong', semanticUsed: semCorr };
    if (!continuation && ratio >= 1.05 && (distinctive >= 2 || (distinctive >= 1 && strength >= 0.65)) && strength >= 0.45)
      return { confidence: 'high', reason: 'prefix-distinctive', semanticUsed: false };
    if (!continuation && semCorr && ratio >= 1.0 && strength >= 0.45)
      return { confidence: 'high', reason: 'prefix+semantic', semanticUsed: true };
    if (continuation && strength >= 0.5 && ratio >= 0.5)
      return { confidence: 'high', reason: 'continuation-prefix', semanticUsed: false };
    return { confidence: 'medium', reason: 'prefix-below-bar', semanticUsed: false };
  }

  // summary / assoc / null：只靠摘要命中，要求更严；向量佐证也需要词面区分度。
  if (explicitHistory) {
    if (named || (ratio >= 1.25 && distinctive >= 1) || (pinned && ratio >= 1.1))
      return { confidence: 'high', reason: semCorr ? 'summary-historical+semantic' : 'summary-historical', semanticUsed: semCorr && ratio < 1.25 && !named && !pinned };
    return { confidence: 'medium', reason: 'summary-historical-weak', semanticUsed: false };
  }
  if (named && strength >= 0.45)
    return { confidence: 'high', reason: semCorr ? 'named-summary+semantic' : 'named-summary', semanticUsed: semCorr };
  if (!continuation && ratio >= 1.35 && strength >= 0.5 && distinctive >= 1)
    return { confidence: 'high', reason: semCorr ? 'summary-strong+semantic' : 'summary-strong', semanticUsed: semCorr };
  if (!continuation && pinned && ratio >= 1.15 && strength >= 0.45 && distinctive >= 1)
    return { confidence: 'high', reason: semCorr ? 'pinned-summary+semantic' : 'pinned-summary', semanticUsed: semCorr };
  if (!continuation && semCorr && ratio >= 1.1 && strength >= 0.55 && distinctive >= 1)
    return { confidence: 'high', reason: 'summary+semantic', semanticUsed: true };
  if (!continuation && semStrong && ratio >= 1.0 && strength >= 0.55)
    return { confidence: 'high', reason: 'summary+semantic-strong', semanticUsed: true };
  if (continuation && strength >= 0.6 && ratio >= 0.75 && distinctive >= 1)
    return { confidence: 'high', reason: 'continuation-summary', semanticUsed: false };
  return { confidence: 'medium', reason: 'summary-below-bar', semanticUsed: false };
}

interface SemanticOnlyInput {
  readonly similarity: number;
  readonly strength: number;
  readonly zone: Zone;
  readonly pinned: boolean;
  readonly corePref: boolean;
  readonly named: boolean;
  readonly distinctive: number;
  readonly intent: RecallIntentDecision;
  readonly thresholds: SemanticThresholds;
}

/** 语义独有候选（确定性未过线）：向量单独绝不保证高置信，必须还有活跃强记忆/置顶 + 词面佐证。 */
function judgeSemanticOnlyConfidence(input: SemanticOnlyInput): { readonly confidence: AssociativeConfidence; readonly reason: string } {
  const { similarity, strength, zone, pinned, corePref, named, distinctive, intent, thresholds } = input;
  if (zone === 'faded' && !intent.explicitHistory)
    return { confidence: 'medium', reason: 'semantic-faded' };
  if (strength < SEMANTIC_MIN_STRENGTH && !pinned)
    return { confidence: 'low', reason: 'semantic-low-strength' };
  if (similarity < thresholds.anchor)
    return { confidence: 'medium', reason: 'semantic-below-anchor' };
  // 置顶的核心偏好/约定/规则在强语义相似下可直接作为线索，但仍要求高于 anchor。
  if (pinned && corePref && similarity >= thresholds.anchor + 0.03)
    return { confidence: 'high', reason: 'semantic-pinned-core' };
  if (!(named || distinctive >= 1))
    return { confidence: 'medium', reason: 'semantic-no-lexical-corroboration' };
  if (intent.continuation && similarity < Math.min(0.95, thresholds.anchor + 0.06))
    return { confidence: 'medium', reason: 'semantic-continuation-strict' };
  if (pinned || strength >= 0.65)
    return { confidence: 'high', reason: 'semantic-corroborated' };
  return { confidence: 'medium', reason: 'semantic-medium-strength' };
}

function semanticNorm(similarity: number | null, thresholds: SemanticThresholds): number {
  if (similarity === null || !(similarity > thresholds.floor))
    return 0;
  return clamp((similarity - thresholds.floor) / Math.max(0.05, 0.75 - thresholds.floor), 0, 1);
}

function priorityOf(input: {
  readonly deterministic: boolean;
  readonly match: MatchKind | null;
  readonly ratio: number;
  readonly strength: number;
  readonly pinned: boolean;
  readonly similarity: number | null;
  readonly thresholds: SemanticThresholds;
}): number {
  const matchWeight = input.match === 'exact' ? 1
    : input.match === 'prefix' ? 0.85
      : input.match === 'summary' ? 0.62 : input.match === 'assoc' ? 0.5 : 0.5;
  const detQuality = input.deterministic ? matchWeight * Math.min(1, input.ratio / 1.6) : 0;
  const sem = semanticNorm(input.similarity, input.thresholds);
  const value = 0.5 * detQuality + 0.26 * clamp(input.strength, 0, 1)
    + 0.12 * (input.pinned ? 1 : 0) + 0.12 * sem;
  return Math.round(value * 1e6) / 1e6;
}

function isCorePreference(candidate: Pick<RecallResult, 'tags'>): boolean {
  const tags = Array.isArray(candidate.tags) ? candidate.tags : [];
  return tags.some(tag => CORE_PREFERENCE_TAGS.some(word => String(tag).includes(word)));
}

function isLatestDecision(candidate: Pick<RecallResult, 'topic' | 'summary'>, nowMs: number): boolean {
  if (!(nowMs > 0))
    return false;
  return DECISION_RE.test(`${candidate.topic}\n${candidate.summary}`);
}

/**
 * 必保项判定（按 high 顺序）：用户点名/置顶、前排精确锚点、高强度核心偏好/规则/最新决定、
 * 续聊前排高强度候选。必保项先占预留，其余按边际价值/Token 成本补位。
 */
export function computeMustKeepIds(
  high: readonly AssociativeCandidate[],
  intent: RecallIntentDecision,
  _currentText: string = '',
  nowMs: number = Date.now(),
): string[] {
  const ids: string[] = [];
  high.forEach((candidate, index) => {
    const evidence = candidate.evidence;
    let must = false;
    if (evidence.named && evidence.ratio >= 0.8)
      must = true;
    else if (evidence.pinned && (evidence.ratio >= 1.5
      || (evidence.ratio >= 1.25 && (evidence.distinctive >= 1 || isCorePreference(candidate) || evidence.strength >= 0.7))))
      must = true;
    else if (isCorePreference(candidate) && evidence.ratio >= 1.3 && evidence.distinctive >= 1
      && evidence.strength >= 0.65 && index < 5)
      must = true;
    else if (isLatestDecision(candidate, nowMs) && evidence.ratio >= 1.3 && index < 3 && evidence.strength >= 0.6) {
      const ageDays = (nowMs - evidence.lastReinforcedMs) / 86_400_000;
      if (Number.isFinite(ageDays) && ageDays <= 14)
        must = true;
    }
    if (!must && intent.purpose === 'continuation' && index < 2 && evidence.strength >= 0.6)
      must = true;
    if (must)
      ids.push(candidate.id);
  });
  return ids;
}

// ================================================================ 语义候选 / 去重 / 主选择

function semanticReportOf(
  attempted: boolean,
  signal: SemanticQuerySignal | null,
  considered: number,
): SemanticReport {
  if (!attempted || signal === null)
    return { attempted, available: false, returned: 0, considered: 0 };
  const report: { attempted: boolean; available: boolean; degraded?: string; returned: number; considered: number; durationMs?: number } = {
    attempted: true, available: signal.ok, returned: signal.ok ? signal.candidates.length : 0, considered,
  };
  if (!signal.ok && signal.degraded !== undefined)
    report.degraded = signal.degraded;
  if (signal.durationMs !== undefined)
    report.durationMs = signal.durationMs;
  return report;
}

function diceSets(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0)
    return 0;
  let shared = 0;
  for (const token of left) {
    if (right.has(token))
      shared += 1;
  }
  return (2 * shared) / (left.size + right.size);
}

function candidateSimilarity(left: AssociativeCandidate, right: AssociativeCandidate): number {
  const leftTopic = similarityTokens(left.topic);
  const rightTopic = similarityTokens(right.topic);
  const leftSummary = similarityTokens(left.summary);
  const rightSummary = similarityTokens(right.summary);
  const topic = diceSets(leftTopic, rightTopic);
  const summary = diceSets(leftSummary, rightSummary);
  return 0.72 * topic + 0.28 * summary;
}

function normaliseTopic(topic: string): string {
  return compactAlnum(topic);
}

function sortHigh(candidates: AssociativeCandidate[], rankOf: ReadonlyMap<string, number>): AssociativeCandidate[] {
  return [...candidates].sort((left, right) => {
    if (right.priority !== left.priority)
      return right.priority - left.priority;
    const rankDiff = (rankOf.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (rankOf.get(right.id) ?? Number.MAX_SAFE_INTEGER);
    if (rankDiff !== 0)
      return rankDiff;
    return left.id.localeCompare(right.id);
  });
}

/**
 * 新旧冲突与近重复处理（只在 high 集合内做）：
 * - 同一主题（规范化后相同）视为同一条记忆的新旧版本 → 最新强化/更新时间优先，旧版不并列注入；
 * - 文本近重复（主题 Dice 加权 ≥ 0.72，或主题几乎相同且摘要相近）→ 高分者保留；分数接近
 *   （≥80%）时更新者优先；
 * - 同 id 只留首条；语义独有高置信最多 SEMANTIC_ONLY_HIGH_LIMIT 条。
 */
function dedupeHigh(
  rawHigh: readonly AssociativeCandidate[],
  rankOf: ReadonlyMap<string, number>,
): { readonly high: AssociativeCandidate[]; readonly dropped: DroppedCandidate[] } {
  const dropped: DroppedCandidate[] = [];

  // 0) 语义独有高置信配额（先按优先级选前 N，其余降为 medium 放进 gated 由调用方合并）。
  //    这里只接收已限配额的 rawHigh；配额在调用方完成。

  // 1) 同 id 去重。
  const byId = new Map<string, AssociativeCandidate>();
  for (const candidate of rawHigh) {
    if (byId.has(candidate.id)) {
      dropped.push({ id: candidate.id, reason: 'duplicate-id', keptId: candidate.id });
      continue;
    }
    byId.set(candidate.id, candidate);
  }

  // 2) 同主题新旧冲突：最新 lastReinforcedAt 胜出（相同则优先级高者）。
  const topicWinner = new Map<string, AssociativeCandidate>();
  const sameTopicLosers: AssociativeCandidate[] = [];
  for (const candidate of byId.values()) {
    const key = normaliseTopic(candidate.topic);
    if (key.length < 2) {
      // 没有有效主题的条目不按主题合并，留给近重复判断。
      topicWinner.set(`\u0000id:${candidate.id}`, candidate);
      continue;
    }
    const existing = topicWinner.get(key);
    if (existing === undefined) {
      topicWinner.set(key, candidate);
      continue;
    }
    const existingMs = existing.evidence.lastReinforcedMs;
    const candidateMs = candidate.evidence.lastReinforcedMs;
    const candidateNewer = candidateMs > existingMs
      || (candidateMs === existingMs && candidate.priority > existing.priority
        && candidate.id.localeCompare(existing.id) < 0);
    if (candidateNewer) {
      sameTopicLosers.push(existing);
      topicWinner.set(key, candidate);
    }
    else {
      sameTopicLosers.push(candidate);
    }
  }
  const newestFirst = (a: AssociativeCandidate, b: AssociativeCandidate): number =>
    b.evidence.lastReinforcedMs - a.evidence.lastReinforcedMs || b.priority - a.priority;
  sameTopicLosers.sort(newestFirst);
  const winners = [...topicWinner.values()];

  // 3) 近重复：按优先级（分数接近时更新者优先）贪心保留。
  const ranked = sortHigh(winners, rankOf);
  const kept: AssociativeCandidate[] = [];
  for (const candidate of ranked) {
    let replacedIndex = -1;
    let duplicateOf: string | null = null;
    for (let index = 0; index < kept.length; index += 1) {
      const other = kept[index]!;
      const similarity = candidateSimilarity(candidate, other);
      const topicSame = normaliseTopic(candidate.topic) === normaliseTopic(other.topic)
        && normaliseTopic(candidate.topic).length >= 2;
      if (!(similarity >= 0.72 || (topicSame && similarity >= 0.5)))
        continue;
      const candidateNewer = candidate.evidence.lastReinforcedMs > other.evidence.lastReinforcedMs;
      const closePriority = candidate.priority >= other.priority * 0.8;
      if (candidateNewer && closePriority && candidate.priority > other.priority) {
        replacedIndex = index;
        duplicateOf = other.id;
      }
      else {
        duplicateOf = other.id;
        replacedIndex = -1;
      }
      break;
    }
    if (duplicateOf !== null && replacedIndex >= 0) {
      const removed = kept[replacedIndex]!;
      kept[replacedIndex] = candidate;
      dropped.push({ id: removed.id, reason: 'duplicate', keptId: candidate.id });
      continue;
    }
    if (duplicateOf !== null) {
      dropped.push({ id: candidate.id, reason: 'duplicate', keptId: duplicateOf });
      continue;
    }
    kept.push(candidate);
  }

  for (const loser of sameTopicLosers) {
    let winnerId = '';
    // 找回真正的胜出者 id：同主题分组里胜者仍在 kept 或随后被近重复合并到更优者。
    const keptSameTopic = kept.find(item => normaliseTopic(item.topic) === normaliseTopic(loser.topic));
    if (keptSameTopic !== undefined)
      winnerId = keptSameTopic.id;
    else {
      const already = dropped.find(item => item.id === loser.id);
      if (already !== undefined)
        continue;
      // 胜者也因近重复被合并：记录为被新版取代。
      winnerId = topicWinner.get(normaliseTopic(loser.topic))?.id ?? loser.id;
    }
    if (winnerId === loser.id)
      continue;
    dropped.push({ id: loser.id, reason: 'superseded', keptId: winnerId });
  }

  return { high: sortHigh(kept, rankOf), dropped };
}

interface DeterministicContext {
  readonly entriesById: ReadonlyMap<string, IndexEntry>;
  readonly intent: RecallIntentDecision;
  readonly focusText: string;
  readonly lexicalText: string;
  readonly namedText: string;
  readonly thresholds: SemanticThresholds;
  readonly config: MemoryConfig;
}

function buildDeterministicCandidate(
  result: RecallResult,
  entry: IndexEntry | undefined,
  ctx: DeterministicContext,
  similarity: number | null,
): AssociativeCandidate {
  const { intent, thresholds, config } = ctx;
  const strength = typeof result.strength === 'number' && Number.isFinite(result.strength) ? result.strength : 0;
  const zone: Zone = entry?.zone === 'faded' ? 'faded' : 'hot';
  const pinned = entry?.pin === true;
  const rep = typeof entry?.rep === 'number' && Number.isFinite(entry.rep) ? entry.rep : 0;
  const lastReinforcedMs = Date.parse(entry?.lastReinforcedAt ?? '');
  const namedTextCompact = compactAlnum(ctx.namedText);
  const named = isNamedInText(result, namedTextCompact, strength, pinned);
  const queryDistinctive = distinctiveQueryTokens(ctx.lexicalText);
  const distinctive = countDistinctiveOverlap(queryDistinctive, result);
  const threshold = config.recall_threshold;
  const rawRatio = threshold > 0 ? result.score / threshold : (result.score > 0 ? 4 : 0);
  const ratio = clamp(intent.continuation ? rawRatio / HISTORY_EFFECTIVE_WEIGHT : rawRatio, 0, 9.99);
  // 0.40~corroborate 之间的相似度不参与任何提分/升档（实测负例可达 0.466）。
  const effectiveSimilarity = similarity !== null && similarity >= thresholds.corroborate ? similarity : null;
  const judged = judgeDeterministicConfidence({
    match: result.match, ratio, strength, zone, pinned, named, distinctive, rep, intent,
    semantic: effectiveSimilarity, thresholds,
  });
  const semanticUsed = judged.semanticUsed;
  const priority = priorityOf({
    deterministic: true, match: result.match, ratio, strength, pinned, similarity: effectiveSimilarity, thresholds,
  });
  const evidence: AssociativeEvidence = {
    deterministic: result.score, ratio, match: result.match, semantic: effectiveSimilarity,
    pinned, zone, strength, rep, named, distinctive, lastReinforcedMs, reason: judged.reason,
  };
  return {
    ...result,
    clue: 'normal',
    confidence: judged.confidence,
    semantic: semanticUsed,
    provenance: semanticUsed ? 'hybrid' : 'deterministic',
    priority,
    evidence,
  };
}

/**
 * 本地混合同步选择（确定性 + 可选向量增强）。
 *
 * - 意图 need=false → 返回空选择（不跑确定性/向量路径）。
 * - 确定性资格/排序/分数完全来自 `selectRecall`（含 R1/R2 保守分层、R6 时间窗、MMR）。
 * - 语义通道只做增强：为确定性候选提供校准加权与边界升档；语义独有候选必须同时满足
 *   高相似（anchor）+ 活跃高强度/置顶 + 词面区分度佐证，且最多 SEMANTIC_ONLY_HIGH_LIMIT 条。
 * - 任何语义模块缺失/超时/异常 → 自动退化为确定性路径，不抛错、不阻塞。
 */
export async function selectAssociativeRecall(
  entries: readonly IndexEntry[],
  query: RecallTextQuery | string,
  now: UtcInstant,
  decay?: DecayPolicy,
  config?: MemoryConfig,
  options: AssociativeRecallOptions = {},
): Promise<AssociativeSelection> {
  const resolvedConfig = config ?? DEFAULT_CONFIG;
  const policy = decay ?? createDecayPolicy(resolvedConfig);
  const normalized = normalizeAssociativeQuery(query);
  const intent = classifyRecallIntent({ current: normalized.current, history: normalized.history });
  const focus = buildAssociativeFocus(normalized, intent);
  const thresholds: SemanticThresholds = { ...DEFAULT_SEMANTIC_THRESHOLDS, ...(options.semanticThresholds ?? {}) };

  const emptySelection = (semantic: SemanticReport): AssociativeSelection => ({
    intent, focusedQuery: focus.text, semantic, matches: [], high: [], gated: [], dropped: [], mustKeepIds: [],
  });

  if (!intent.need)
    return emptySelection({ attempted: false, available: false, returned: 0, considered: 0 });

  const safeEntries = Array.isArray(entries) ? entries : [];
  const entriesById = new Map<string, IndexEntry>();
  for (const entry of safeEntries) {
    if (entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
      entriesById.set(entry.id, entry);
  }

  const deterministic = safeEntries.length > 0
    ? selectRecall(safeEntries, { current: normalized.current, history: normalized.history }, now, policy, resolvedConfig)
    : [];

  const nowMs = options.nowMs !== undefined ? options.nowMs() : Date.parse(now);
  const lastUser = lastUserTopic(normalized.history);
  const lexicalText = intent.continuation && lastUser !== null
    ? `${lastUser}\n${normalized.current.join('\n')}`
    : normalized.current.join('\n');
  const namedText = intent.continuation && lastUser !== null
    ? `${lastUser}\n${normalized.current.join('\n')}`
    : normalized.current.join('\n');

  // ---- 可选语义查询（有界、降级安全） ----
  const semanticEnabled = options.semantic !== null && options.semanticEnabled !== false;
  const semanticFn: SemanticQueryFn | null = options.semantic === undefined ? defaultSemanticQuery : options.semantic;
  let signal: SemanticQuerySignal | null = null;
  let attempted = false;
  const semanticEntries = safeEntries.slice(0, 2000).map(entry => ({
    id: entry.id, topic: entry.topic, summary: entry.summary, tags: entry.tags,
  }));
  if (semanticEnabled && semanticFn !== null && semanticEntries.length > 0 && focus.text !== '') {
    attempted = true;
    try {
      const bridgeOptions: { timeoutMs?: number; topK: number; minSimilarity: number; signal?: AbortSignal } = {
        topK: Math.min(64, Math.max(16, deterministic.length + 8)),
        minSimilarity: 0,
      };
      if (options.semanticTimeoutMs !== undefined)
        bridgeOptions.timeoutMs = options.semanticTimeoutMs;
      if (options.signal !== undefined)
        bridgeOptions.signal = options.signal;
      signal = await semanticFn(semanticEntries, focus.text, bridgeOptions);
    }
    catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'ERROR';
      signal = { ok: false, candidates: [], degraded: code };
    }
  }
  const candidatesById = new Map<string, { similarity: number; score?: number }>();
  if (signal !== null && signal.ok) {
    for (const candidate of signal.candidates) {
      if (typeof candidate.id === 'string' && Number.isFinite(candidate.similarity))
        candidatesById.set(candidate.id, candidate);
    }
  }
  const semantic: SemanticReport = semanticReportOf(attempted, signal, candidatesById.size);

  const ctx: DeterministicContext = {
    entriesById, intent, focusText: focus.text, lexicalText, namedText, thresholds,
    config: resolvedConfig,
  };

  const matches: AssociativeCandidate[] = [];
  const rankOf = new Map<string, number>();
  const seenIds = new Set<string>();
  for (const result of deterministic) {
    if (result === null || typeof result !== 'object' || typeof result.id !== 'string' || seenIds.has(result.id))
      continue;
    seenIds.add(result.id);
    const sim = candidatesById.get(result.id)?.similarity;
    const similarity = sim !== undefined && Number.isFinite(sim) ? clamp(sim, 0, 1) : null;
    rankOf.set(result.id, rankOf.size);
    matches.push(buildDeterministicCandidate(result, entriesById.get(result.id), ctx, similarity));
  }

  // ---- 语义独有候选：确定性未过线，但向量强相似且词面/活跃度佐证 ----
  const semanticOnly: AssociativeCandidate[] = [];
  // 句首“继续/接着”但没有真正承接内容（如“继续排查支付回调丢单”）是明确的新主题：
  // 确定性 R1/R2 会按当前新主题判断；语义通道不能再绕过它，把旧话题的近似记忆拉回来。
  const continuationPrefixedNewTopic = !intent.continuation
    && normalized.current.some(text => /^(?:继续|接着|往下|go\s+on|continue)/iu.test(text.trim()));
  if (signal !== null && signal.ok) {
    const orderedSemantic = [...(signal.candidates)].sort((left, right) => right.similarity - left.similarity || left.id.localeCompare(right.id));
    for (const candidate of orderedSemantic) {
      if (typeof candidate.id !== 'string' || seenIds.has(candidate.id))
        continue;
      if (continuationPrefixedNewTopic)
        continue;
      const entry = entriesById.get(candidate.id);
      if (entry === undefined)
        continue;
      const similarity = clamp(candidate.similarity, 0, 1);
      if (similarity < thresholds.floor)
        continue;
      const strength = policy.evaluate(entry, now).strength;
      const namedTextCompact = compactAlnum(namedText);
      const named = isNamedInText({ topic: entry.topic, summary: entry.summary, tags: entry.tags }, namedTextCompact, strength, entry.pin === true);
      const queryDistinctive = distinctiveQueryTokens(lexicalText);
      const distinctive = countDistinctiveOverlap(queryDistinctive, { topic: entry.topic, summary: entry.summary, tags: entry.tags });
      const judged = judgeSemanticOnlyConfidence({
        similarity, strength, zone: entry.zone, pinned: entry.pin === true,
        corePref: isCorePreference(entry), named, distinctive, intent, thresholds,
      });
      if (judged.confidence !== 'high')
        continue;
      const threshold = resolvedConfig.recall_threshold;
      const score = Math.round(threshold * (0.95 + Math.max(0, similarity - thresholds.anchor) * 2) * 1e6) / 1e6;
      const priority = priorityOf({
        deterministic: false, match: 'assoc', ratio: 0, strength, pinned: entry.pin === true, similarity, thresholds,
      });
      const lastReinforcedMs = Date.parse(entry.lastReinforcedAt ?? '');
      semanticOnly.push({
        id: entry.id, topic: entry.topic, summary: entry.summary, tags: entry.tags,
        strength, match: 'assoc', score, clue: 'normal', confidence: 'high',
        semantic: true, provenance: 'semantic', priority,
        evidence: {
          deterministic: 0, ratio: 0, match: 'assoc', semantic: similarity,
          pinned: entry.pin === true, zone: entry.zone, strength, rep: entry.rep, named, distinctive,
          lastReinforcedMs, reason: judged.reason,
        },
      });
    }
  }
  const semanticOnlySorted = sortHigh(semanticOnly, new Map());
  const semanticOnlyHigh = semanticOnlySorted.slice(0, SEMANTIC_ONLY_HIGH_LIMIT);
  const semanticOnlyExtra = semanticOnlySorted.slice(SEMANTIC_ONLY_HIGH_LIMIT);
  for (const extra of semanticOnlyExtra) {
    matches.push({ ...extra, confidence: 'medium', evidence: { ...extra.evidence, reason: 'semantic-only-cap' } });
  }
  for (const extra of semanticOnlyHigh)
    matches.push(extra);

  // ---- 置信门控 ----
  const gated: GatedCandidate[] = [];
  const rawHigh: AssociativeCandidate[] = [];
  for (const candidate of matches) {
    if (candidate.confidence === 'high') {
      rawHigh.push(candidate);
    }
    else {
      gated.push({
        id: candidate.id, confidence: candidate.confidence, reason: candidate.evidence.reason,
        score: candidate.score, semantic: candidate.evidence.semantic,
      });
    }
  }

  const { high: dedupedHigh, dropped } = dedupeHigh(rawHigh, rankOf);
  // high 配额与档位对齐：normal 3 / strong 5 / comprehensive 8。
  // 普通查询命中再多也只把最强的高置信项列为 high；其余降为 medium 留在 gated，
  // 需要时可由第二段 memory_recall 按明确目的继续读取，而不是自动注入一长串。
  const currentText = normalized.current.join('\n');
  const nowForMust = Number.isFinite(nowMs) ? nowMs : Date.now();
  const provisionalMust = computeMustKeepIds(dedupedHigh, intent, currentText, nowForMust);
  const plannedTier = chooseInjectionTier(dedupedHigh, provisionalMust, intent, currentText);
  const highCap = plannedTier === 'comprehensive'
    ? ASSOCIATIVE_HIGH_CAP_COMPREHENSIVE
    : plannedTier === 'strong' ? ASSOCIATIVE_HIGH_CAP : 3;
  const high = dedupedHigh.slice(0, highCap);
  for (const extra of dedupedHigh.slice(highCap)) {
    gated.push({
      id: extra.id, confidence: 'medium', reason: 'high-quota',
      score: extra.score, semantic: extra.evidence.semantic,
    });
  }
  // 被去重掉的候选也进入 gated 方便遥测（标记为 dropped 侧）。
  const mustKeepIds = computeMustKeepIds(high, intent, currentText, nowForMust);

  return {
    intent, focusedQuery: focus.text, semantic, matches, high, gated, dropped, mustKeepIds,
  };
}

// ================================================================ 普通 RecallMatch 的等价门控（harness 无元数据时）

/**
 * 当 harness 的 recall 端口不是 createFileRecall（拿不到 IndexEntry/语义元数据）时，
 * 用普通 RecallMatch 做同一套置信门控（无 zone/pin 信息，按热区、未置顶处理）。
 * 这样 associative 模式对任意端口都有一致行为，也便于测试预算逻辑。
 */
export function selectAssociativeFromMatches(
  matches: readonly (RecallResult & { readonly clue?: 'strong' | 'normal' })[],
  intent: RecallIntentDecision,
  config?: MemoryConfig,
  focusText: string = '',
  thresholdsInput?: Partial<SemanticThresholds>,
  nowIso: string = new Date().toISOString(),
): AssociativeSelection {
  const resolvedConfig = config ?? DEFAULT_CONFIG;
  const thresholds: SemanticThresholds = { ...DEFAULT_SEMANTIC_THRESHOLDS, ...(thresholdsInput ?? {}) };
  const nowMs = Date.parse(nowIso);
  const focus = focusText;
  if (!intent.need)
    return {
      intent, focusedQuery: focus, semantic: { attempted: false, available: false, returned: 0, considered: 0 },
      matches: [], high: [], gated: [], dropped: [], mustKeepIds: [],
    };
  const namedTextCompact = compactAlnum(focusText);
  const queryDistinctive = distinctiveQueryTokens(focusText);
  const threshold = resolvedConfig.recall_threshold;
  const enriched: AssociativeCandidate[] = [];
  const rankOf = new Map<string, number>();
  const seen = new Set<string>();
  for (const match of Array.isArray(matches) ? matches : []) {
    if (match === null || typeof match !== 'object' || typeof match.id !== 'string' || seen.has(match.id))
      continue;
    seen.add(match.id);
    rankOf.set(match.id, rankOf.size);
    const strength = typeof match.strength === 'number' && Number.isFinite(match.strength) ? match.strength : 0;
    // 普通 RecallMatch 没有 pin/zone 字段；若调用方（或测试假端口）显式带了 pin 则尊重，
    // 否则按未置顶/热区处理。真实库路径的 pin/zone 来自 selectAssociativeRecall 的元数据旁路。
    const pinned = (match as { readonly pin?: unknown }).pin === true;
    const named = isNamedInText(match, namedTextCompact, strength, pinned);
    const distinctive = countDistinctiveOverlap(queryDistinctive, match);
    const rawRatio = threshold > 0 ? match.score / threshold : (match.score > 0 ? 4 : 0);
    const ratio = clamp(intent.continuation ? rawRatio / HISTORY_EFFECTIVE_WEIGHT : rawRatio, 0, 9.99);
    const judged = judgeDeterministicConfidence({
      match: match.match, ratio, strength, zone: 'hot', pinned, named, distinctive, rep: 0,
      intent, semantic: null, thresholds,
    });
    const priority = priorityOf({
      deterministic: true, match: match.match, ratio, strength, pinned, similarity: null, thresholds,
    });
    enriched.push({
      ...match,
      clue: match.clue === 'strong' ? 'strong' : 'normal',
      confidence: judged.confidence,
      semantic: false,
      provenance: 'deterministic',
      priority,
      evidence: {
        deterministic: match.score, ratio, match: match.match, semantic: null,
        pinned, zone: 'hot', strength, rep: 0, named, distinctive, lastReinforcedMs: nowMs,
        reason: judged.reason,
      },
    });
  }
  const gated: GatedCandidate[] = [];
  const rawHigh: AssociativeCandidate[] = [];
  for (const candidate of enriched) {
    if (candidate.confidence === 'high')
      rawHigh.push(candidate);
    else {
      gated.push({
        id: candidate.id, confidence: candidate.confidence, reason: candidate.evidence.reason,
        score: candidate.score, semantic: null,
      });
    }
  }
  const { high, dropped } = dedupeHigh(rawHigh, rankOf);
  const mustKeepIds = computeMustKeepIds(high, intent, focusText, Number.isFinite(nowMs) ? nowMs : Date.now());
  return {
    intent, focusedQuery: focus, semantic: { attempted: false, available: false, returned: 0, considered: 0 },
    matches: enriched, high, gated, dropped, mustKeepIds,
  };
}

// ================================================================ 第一段预算 / 溢出线索

export interface MemoryInjectionPlan {
  readonly tier: InjectionTier;
  /** 因预算只保留最紧凑线索（id/topic/短 gist/deepRead）的条目 id。 */
  readonly cueIds: readonly string[];
  /** 高置信但未放入 memories 的条数；0 表示没有溢出。 */
  readonly overflowCount: number;
  /** 溢出条目中最高优先的若干条紧凑线索（id+topic）。 */
  readonly overflowItems: readonly { readonly id: string; readonly topic: string }[];
}

export interface InjectionPlanOptions {
  /** 绝对行数上限（config.inject_max_rows）。 */
  readonly maxRows: number;
  /** 最后硬顶（config.inject_max_tokens；<=0 视为关闭自动注入）。 */
  readonly hardMaxTokens: number;
  readonly count: (text: string) => number;
  readonly render: (entries: readonly AssociativeCandidate[], plan: MemoryInjectionPlan) => string;
  /** 当前真实用户文本（综合/高风险档位识别）；不传时只看 intent.signals。 */
  readonly currentText?: string;
  /** 必保项 id（按优先级）；不传则用 computeMustKeepIds 计算。 */
  readonly mustKeepIds?: readonly string[];
  /** 溢出线索最多列出几条 id+topic（默认 3）。 */
  readonly overflowItemLimit?: number;
  /** 时钟（判定最新决定用）。 */
  readonly nowMs?: number;
}

export interface InjectionPlanResult {
  readonly entries: readonly AssociativeCandidate[];
  readonly plan: MemoryInjectionPlan;
  readonly tier: InjectionTier;
  readonly tierMaxRows: number;
  readonly tierTargetTokens: number;
  readonly effectiveBudgetTokens: number;
  readonly hardMaxTokens: number;
  readonly estimatedTokens: number;
  readonly expandedCount: number;
  readonly cueCount: number;
  readonly overflowCount: number;
  readonly upgradedToSafe: boolean;
  readonly overHardCap: boolean;
  readonly mustKeepIds: readonly string[];
}

const SYNTHESIS_RE = /(?:所有|全部|一切|综合|汇总|梳理|盘点|列全|列一下|一并|一次性|全面|系统地|都(?:有|是)?哪些|哪些(?:约定|偏好|规则|规范|习惯|禁忌))/u;
const SYNTHESIS_DOMAIN_RE = /(?:约定|偏好|规则|规范|习惯|禁忌|决策|决定|记忆|相关|历史|之前|我们|项目|配置|要求|原则|口径|标准|流程|必须|不能)/u;
const RISK_RE = /(?:删除|清空|彻底清除|强制|覆盖|恢复|迁移|重启|回滚|部署|发布|上线|批量|不可逆|高风险|重装|重置|卸载|格式化)/u;

/** 档位选择：只有确实存在多条不同必保高置信记忆/明确综合/高风险时才升级。 */
export function chooseInjectionTier(
  high: readonly AssociativeCandidate[],
  _mustKeepIds: readonly string[],
  intent: RecallIntentDecision,
  currentText: string = '',
): InjectionTier {
  if (high.length === 0)
    return 'normal';
  const synthesis = SYNTHESIS_RE.test(currentText) && SYNTHESIS_DOMAIN_RE.test(currentText);
  const risk = RISK_RE.test(currentText) && (intent.explicitHistory || intent.strong);

  // 只有用户明确要求综合/盘点全部相关记忆，或高风险操作有明确记忆线索时才放宽到综合档；
  // “碰巧命中多条”本身不是综合请求，仍走 normal / strong，避免一次注入 8 条与 Token 膨胀。
  if (synthesis || risk)
    return 'comprehensive';
  if (high.length >= 4)
    return 'strong';
  return 'normal';
}

function overflowItemsOf(high: readonly AssociativeCandidate[], entries: readonly AssociativeCandidate[], limit: number): { readonly id: string; readonly topic: string }[] {
  const chosen = new Set(entries.map(entry => entry.id));
  const items: { readonly id: string; readonly topic: string }[] = [];
  for (const candidate of high) {
    if (chosen.has(candidate.id))
      continue;
    items.push({ id: candidate.id, topic: candidate.topic });
    if (items.length >= limit)
      break;
  }
  return items;
}

function planMetaOf(
  tier: InjectionTier,
  high: readonly AssociativeCandidate[],
  entries: readonly AssociativeCandidate[],
  cueIds: ReadonlySet<string>,
  overflowItemLimit: number,
): MemoryInjectionPlan {
  const overflowCount = Math.max(0, high.length - entries.length);
  return {
    tier,
    cueIds: entries.filter(entry => cueIds.has(entry.id)).map(entry => entry.id),
    overflowCount,
    overflowItems: overflowCount > 0 ? overflowItemsOf(high, entries, overflowItemLimit) : [],
  };
}

/**
 * 第一段自动注入规划：
 * 1. 先算档位（normal/strong/comprehensive）与必保项；
 * 2. 必保项按优先级逐个尝试完整卡 → 放不下先允许升到安全顶（hardMaxTokens，仅必保）→
 *    再放不下改为最紧凑线索（cueIds/deepRead）→ 连线索都放不下就留在 overflow 明确提示；
 * 3. 其余高置信项按边际价值/Token 成本贪心补位（不超过档位行数/目标预算）；
 * 4. 任何未进入 memories 的高置信条目都计入 overflowCount，并在渲染中明确提示另有 N 条。
 * 不会返回空（只要 high 非空且硬顶 > 0）：至少保留最高优先项（完整卡或紧凑线索）。
 */
export function planAssociativeInjection(
  highInput: readonly AssociativeCandidate[],
  intent: RecallIntentDecision,
  options: InjectionPlanOptions,
): InjectionPlanResult {
  const high = Array.isArray(highInput) ? highInput.filter(candidate => candidate !== null && typeof candidate === 'object') : [];
  const hard = Number.isFinite(options.hardMaxTokens) ? Math.floor(options.hardMaxTokens) : 0;
  const absoluteRows = Number.isFinite(options.maxRows) ? Math.max(0, Math.floor(options.maxRows)) : 0;
  const empty = (): InjectionPlanResult => ({
    entries: [], plan: { tier: 'normal', cueIds: [], overflowCount: high.length, overflowItems: [] },
    tier: 'normal', tierMaxRows: 0, tierTargetTokens: 0, effectiveBudgetTokens: 0, hardMaxTokens: Math.max(0, hard),
    estimatedTokens: 0, expandedCount: 0, cueCount: 0, overflowCount: high.length, upgradedToSafe: false,
    overHardCap: false, mustKeepIds: [],
  });
  if (high.length === 0)
    return empty();
  if (!(hard > 0) || absoluteRows === 0) {
    // 配置禁用（inject_max_tokens/rows = 0）：不由本函数强行注入。
    const disabled = empty();
    const overflowItemLimit = clamp(options.overflowItemLimit ?? 3, 0, 8);
    return {
      ...disabled,
      plan: { tier: 'normal', cueIds: [], overflowCount: high.length, overflowItems: overflowItemsOf(high, [], overflowItemLimit) },
      overflowCount: high.length,
    };
  }

  const overflowItemLimit = clamp(options.overflowItemLimit ?? 3, 0, 8);
  const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
  const mustKeepIds = options.mustKeepIds !== undefined
    ? [...options.mustKeepIds]
    : computeMustKeepIds(high, intent, options.currentText ?? '', nowMs);
  // 只把仍存在于 high 的 id 当必保项，保持 high 的顺序（已按优先级排序）。
  const mustKeepSet = new Set(mustKeepIds);
  const mustKeep = high.filter(candidate => mustKeepSet.has(candidate.id));
  const baseTier = chooseInjectionTier(high, mustKeep.map(candidate => candidate.id), intent, options.currentText ?? '');
  const baseBudget = ASSOCIATIVE_BUDGETS[baseTier];
  const rowLimit = Math.min(baseBudget.rows, absoluteRows);
  const tierCap = Math.min(baseBudget.tokens, hard);

  const countRender = (entries: readonly AssociativeCandidate[], tier: InjectionTier, cueIds: ReadonlySet<string>): number => {
    const meta = planMetaOf(tier, high, entries, cueIds, overflowItemLimit);
    const text = options.render(entries, meta);
    const counted = options.count(text);
    return Number.isFinite(counted) ? Math.max(0, Math.ceil(counted)) : Number.MAX_SAFE_INTEGER;
  };

  let tier: InjectionTier = baseTier;
  let budget = tierCap;
  let upgradedToSafe = false;
  let overHardCap = false;
  let chosen: AssociativeCandidate[] = [];
  let cueIds = new Set<string>();

  const upgradeToSafe = (): void => {
    if (upgradedToSafe || hard <= budget)
      return;
    upgradedToSafe = true;
    tier = 'safe';
    budget = hard;
  };

  // ---- 1) 必保项预留 ----
  for (const candidate of mustKeep) {
    if (chosen.length >= rowLimit)
      break; // 行数硬限：其余必保项进 overflow 提示，不静默。
    const asFull = [...chosen, candidate];
    if (countRender(asFull, tier, cueIds) <= budget) {
      chosen = asFull;
      continue;
    }
    if (!upgradedToSafe) {
      upgradeToSafe();
      if (countRender(asFull, tier, cueIds) <= budget) {
        chosen = asFull;
        continue;
      }
    }
    // 完整卡放不下 → 保留为最紧凑线索（渲染时标 deepRead + 短 gist）。
    const nextCues = new Set(cueIds);
    nextCues.add(candidate.id);
    if (countRender(asFull, tier, nextCues) <= budget) {
      chosen = asFull;
      cueIds = nextCues;
      continue;
    }
    if (chosen.length === 0) {
      // 单条必要记忆连线索都超预算：仍保留最高优先线索（不能返回空或换成无关短条）。
      // 先尝试升到安全顶（若尚未）；仍放不下则如实标记 overHardCap。
      if (!upgradedToSafe)
        upgradeToSafe();
      if (countRender(asFull, tier, nextCues) > budget)
        overHardCap = true;
      chosen = asFull;
      cueIds = nextCues;
      break;
    }
    // 已有内容且线索也放不下：留在 overflow（计入 overflowCount 并列出 id+topic 线索）。
  }

  // ---- 2) 可选高置信按边际价值 / Token 成本补位 ----
  const optionalRowCap = Math.min(baseBudget.rows, absoluteRows);
  const optionalPool = high
    .filter(candidate => !mustKeepSet.has(candidate.id) && !chosen.some(item => item.id === candidate.id))
    .slice(0, 24);
  const currentCount = (entries: readonly AssociativeCandidate[]): number => countRender(entries, tier, cueIds);
  while (chosen.length < optionalRowCap && optionalPool.length > 0) {
    const baseCount = currentCount(chosen);
    let bestIndex = -1;
    let bestScore = -1;
    for (let index = 0; index < optionalPool.length; index += 1) {
      const candidate = optionalPool[index]!;
      const proposed = [...chosen, candidate];
      const cost = countRender(proposed, tier, cueIds) - baseCount;
      // 可选条目绝不触发安全顶升级；只有必保项能升级。
      if (baseCount + cost > budget)
        continue;
      const value = candidate.priority > 0 ? candidate.priority : 0.001;
      const score = value / Math.max(1, cost);
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    if (bestIndex < 0)
      break;
    const [picked] = optionalPool.splice(bestIndex, 1);
    if (picked === undefined)
      break;
    chosen = [...chosen, picked];
  }

  // ---- 3) 兜底：没有任何必保项/可选条目入选但仍有高置信候选（如单条超档位预算） ----
  if (chosen.length === 0 && high.length > 0) {
    const top = high[0]!;
    upgradeToSafe();
    const asFull = [top];
    if (countRender(asFull, tier, cueIds) <= budget) {
      chosen = asFull;
    }
    else {
      cueIds = new Set([top.id]);
      if (countRender(asFull, tier, cueIds) > budget)
        overHardCap = true;
      chosen = asFull;
    }
  }

  // ---- 4) 展示顺序：完整卡按优先级在前，紧凑线索（deepRead）在后 ----
  const fullCards = chosen.filter(candidate => !cueIds.has(candidate.id));
  const cueCards = chosen.filter(candidate => cueIds.has(candidate.id));
  const fullIds = new Set(fullCards.map(candidate => candidate.id));
  const cueFinalIds = new Set(cueCards.map(candidate => candidate.id));
  // 选入顺序（必保优先 + 可选按性价比补位）只决定“选谁”；展示仍按混合排序优先级，
  // 完整卡在前、紧凑线索在后，模型看到的先后与关联强度一致。
  const entries = [
    ...high.filter(candidate => fullIds.has(candidate.id)),
    ...high.filter(candidate => cueFinalIds.has(candidate.id)),
  ];
  const finalPlan = planMetaOf(tier, high, entries, cueIds, overflowItemLimit);
  const finalText = options.render(entries, finalPlan);
  const estimatedTokens = Math.max(0, Math.ceil(options.count(finalText)));
  const expandedCount = fullCards.length;
  const cueCount = cueCards.length;
  const overflowCount = Math.max(0, high.length - entries.length);
  if (estimatedTokens > hard)
    overHardCap = true;

  return {
    entries,
    plan: finalPlan,
    tier,
    tierMaxRows: rowLimit,
    tierTargetTokens: baseBudget.tokens,
    effectiveBudgetTokens: budget,
    hardMaxTokens: hard,
    estimatedTokens,
    expandedCount,
    cueCount,
    overflowCount,
    upgradedToSafe,
    overHardCap,
    mustKeepIds: mustKeep.map(candidate => candidate.id),
  };
}

// ================================================================ 结果元数据旁路（保持 RecallMatch 形状不变）

const OUTCOMES = new WeakMap<object, AssociativeSelection>();

/** 把联想选择元数据挂在返回数组上（不增字段，不改数组元素形状）。 */
export function attachAssociativeOutcome<T extends object>(matches: T, selection: AssociativeSelection): T {
  OUTCOMES.set(matches, selection);
  return matches;
}

/** 取回 recall 端口挂在数组上的联想选择元数据；普通数组/其他实现返回 undefined。 */
export function getAssociativeOutcome(matches: unknown): AssociativeSelection | undefined {
  if (typeof matches !== 'object' || matches === null)
    return undefined;
  return OUTCOMES.get(matches);
}
