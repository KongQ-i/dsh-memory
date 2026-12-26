# dsh-memory 架构梳理（2.9.1）

本文以仓库当前源码、测试与发行配置为依据，说明 dsh-memory 的职责边界、运行时装配、数据与一致性模型、召回链路、维护生命周期、可观测性和前端结构，并列出已知取舍与技术债。版本行为以源码为准；历史版本说明见 [README.md](../README.md)。

## 1. 设计定位与原则

dsh-memory 是运行在 DeepSeek Harness 内的本地长期记忆插件。它把“记住什么、何时可以想起、记多久、满了怎么办”做成可验证的确定性逻辑，把“自然语言理解与表达”留给模型。

| 原则 | 在实现中的体现 |
| --- | --- |
| 本地优先 | 记忆是记忆根目录内人可读的 Markdown／JSON(L)；模型推理和索引也在本机，不上传整库。 |
| 确定性控制面 | 召回资格、排序、预算、衰减、强化、容量、状态转换、锁和事务均由 TypeScript 代码决定；语义向量只是可选增强。 |
| 模型只做两件事 | 从对话抽取候选（另可确认实际使用），以及按需接收第一段紧凑线索并调用第二段工具深读。 |
| 宁可少注入 | 先做目的门控和置信门控；默认第一段最多 3 条紧凑线索，其余通过工具分页。 |
| 失败可退化 | 语义模型、遥测、自动提取等失败均有降级路径，不阻断主对话或记忆读写；插件更新失败由 DSH 恢复旧版本。 |
| 可恢复与可审计 | 受管写入走锁与事务日志；移除先入回收站；清理与恢复逐条写不含正文的审计记录。 |
| 宿主边界清晰 | 浏览器端只读同源路由；模型工具不能越过路径白名单把任意目录变成导入源或迁移目标。 |

**有意不做的事**：不做云同步或多端写冲突合并；不承诺跨网络文件系统锁有效；不会为了自动整理而让模型改写原文；语义模型缺失时不强行伪造语义命中。

## 2. 运行时装配

### 2.1 包形态

- `package.json` 声明 DSH bundle（`dsh.bundle.patch` → `cordis.patch.yml`）和 Web 客户端入口（`dsh.client`，导出 `./client` → `lib/client.js`）。
- `src/index.ts` 是库导出面，重新导出契约、核心算法、存储、适配器和插件工具；`dist/` 是 `tsc -p tsconfig.build.json` 生成的运行时与声明文件。
- `plugin/host.ts` 的主机插件 `apply(ctx, config)` 是运行入口；`plugin/tools.ts` 注册模型工具；`plugin/scheduler.ts` 调度整点归档。
- 浏览器端 `client.js` 与 `lib/client.js` 是逐字节一致的两份发行拷贝（`scripts/verify.mjs` 强制检查），由宿主模块加载器执行，不依赖前端打包器。

### 2.2 启动顺序

```mermaid
flowchart TD
  A[host.apply] --> B[读 .settings.json 并逐项校验<br/>与 profile 配置合并]
  B --> C[登记根目录策略与日志桥接]
  C --> D[注册只读/写入 HTTP 路由]
  D --> E[注册 memory_* 工具<br/>tools 服务可选]
  E --> F[startupGate<br/>持锁恢复未决事务 + 启动归档调度]
  F --> G[自动召回适配器<br/>auto_recall=true 时]
  F --> H[自动提取器<br/>订阅会话事件/回合结束]
  F --> I[dailyTasksGate<br/>自动导入 → 自动整合]
```

1. **配置与根目录**：行为项以 `<root>/.settings.json` 为主，经类型校验后覆盖 profile 传入项；非法旧值丢弃并回退，避免坏配置让插件失活。根目录由 `memory_root` 或默认 `~/.dsh/memory` 解析。
2. **恢复门闩**：`startupGate` 在启动恢复完成前挡住工具写入、面板写入、迁移和回收。自动归档开启时先恢复事务再补跑落后小时；关闭时仍执行恢复。
3. **可选能力**：没有 `tools` 服务时仍保留面板；自动召回、自动提取、自动导入、自动整合都可独立关闭；回收接口独立注册。
4. **生命周期**：`ctx.effect` 注册清理；卸载时置 `disposed`，后台维护任务不再启动或写盘。

### 2.3 模块分层

| 层 | 目录／文件 | 职责 |
| --- | --- | --- |
| 契约与配置 | `src/contracts.ts`、`src/config.ts` | 记忆条目、正文、命中、待确认项等类型；默认参数、五档容量与输入校验。 |
| 确定性核心 | `src/core/*.ts` | 分词／文本匹配、两段式联想、排序、续聊分层、向量桥接与语义索引、衰减、容量、归档计划、整合、强化、校验、时间。多数为无 I/O 纯函数。 |
| 存储与一致性 | `src/storage/*.ts` | 文件编解码、路径包含、原子写、锁、事务日志、恢复、正文／命中／待确认读写、备份恢复、迁移、回收站、保留期清理。 |
| 外部适配 | `src/adapters/*.ts` | 宿主 Harness 召回桥接、文件召回源、命中采集、自动提取、使用回执归因。 |
| 导入 | `src/import/*.ts` | 发现本机其他工具记忆、忽略规则、候选转换与批量导入。 |
| 入口插件 | `src/plugin/*.ts` | 宿主生命周期、HTTP 路由、14 个模型工具、定时任务、自动导入入口。 |
| 可观测性 | `src/core/privacy.ts`、`runtime-log.ts`、`telemetry.ts`、`memory-use.ts`、`src/storage/runtime-store.ts` | 脱敏、结构化日志、调用遥测、使用回执与受管 JSONL 存储。 |
| 浏览器端 | `client.js` / `lib/client.js` | 记忆面板、星图与仪表盘、记忆索引、调用追踪、设置／待确认；不承担更新，更新由 DSH 插件页原生完成。 |

## 3. 数据模型与落盘布局

### 3.1 记忆根目录

```text
<memory_root>/
├─ INDEX.md                 13 列索引：id、文件、区、tags、last_reinforced_at、rep、conf、
│                           pin、fade_cand、faded_at、created_at、主题、摘要
├─ facts.md                 热区正文（value + reason + 标签／时间元数据）
├─ faded.md                 冷区正文
├─ pending.md               准入前的候选队列
├─ inbox.md                 待用户确认的候选（auto_confirm=false 时）
├─ hits/                    命中分片、已消费分片、隔离区与回执去重
├─ trash/trash.json         真回收站（INDEX 元数据 + 完整正文，30 天默认保留）
├─ backups/<时间>/          manifest.json + 受管文件副本（不是 zip）
├─ .txn/                    事务日志与完成标记，用于崩溃恢复
├─ .lock/                   归档锁（owner、心跳、旁路回收）
├─ .runtime/                遥测、结构化运行日志、使用回执等辅助 JSONL
├─ cursor.json              已归档到的 UTC 小时
├─ .quota.json              模型写入配额账本
├─ reconcile.log            移除／恢复／整合等审计（不含正文）
├─ decay-report.md / consolidate.log / restore.log 等运维记录
└─ .extract.json / .auto-import.json / .consolidate.json 等任务水位／标记
```

`.ui.json`（外观）、`.settings.json`（行为）、`.clock.json`（时钟采样）等点文件也由插件受管；迁移和备份对受管清单有显式枚举。

### 3.2 条目与格式契约

- **`IndexEntry`** 是检索与控制面的主视图：区 `hot|faded`、置顶、置信度、强化计数 `rep`、衰减候选时间、创建／最近强化时间、标签、主题与摘要。
- **`MemoryBody` / `BodyLine`** 保存原文 `value`、理由 `reason`、`key`、标签、事件／观察／更新时间；`INDEX.md` 的摘要由归档生成，正文行反向不存摘要，读取时用索引补齐。
- `storage/repository.ts` 的 `readEntry(root, id)` 先查 INDEX，再按条目所在区读 `facts.md` / `faded.md`；2.7.0 的 `/plugins/dsh-memory/entry` 直接复用这条只读深读路径。
- `storage/format.ts` 对 id、路径片段、时间、标签数量、字段长度和保留分隔序列做双向校验；坏行拒绝并给类别，不回显正文。行格式限定单行自由文本，保留分隔符在写入前拒绝。
- `storage/status.ts` 为面板提供精简的 `MemoryStarView`（摘要截到 120 字、标签最多 6 个），避免把完整正文塞进批量状态响应。

## 4. 写入、并发与一致性

### 4.1 写路径

```mermaid
flowchart LR
  W[memory_remember / 导入 / 自动提取直写] --> Q[配额与分类<br/>created/updated/duplicate]
  Q --> L[withArchiveLock<br/>唯一归档锁]
  L --> P[读 INDEX/双正文/pending]
  P --> A[planAdmit<br/>去重、敏感扫描、长度校验]
  A --> T[prepareTransaction<br/>.txn/*.jsonl + .meta + .claim]
  T --> X[按序应用 INDEX/正文/pending/reconcile]
  X --> D[写 .done 并推进可选 cursor]
  D --> C[清理事务文件]
```

- 超过单批／小时／每日配额或容量边界的新候选进入 `pending.md`，由后续整点归档在额度内重放；过期队列行清理。
- 更新同一主题保留旧值痕迹到 `reconcile.log`；敏感旧值只记哈希，不把旧正文写入审计。
- 所有受管多文件变更使用同一套事务原语：`prepare` 先固化期望旧内容哈希与新内容，应用时逐操作核对当前磁盘状态；完成后写入 `.done`、必要时推进 `cursor.json`，再清理。崩溃恢复把实际内容与日志的“旧／新”哈希比较：已应用的跳过，仍是旧内容的重放，两者都不符则不覆盖并保留现场，交人工处理。
- 事务文件以 `hour#version#runId` 及独占后缀避免同一小时重试互相覆盖；保留孤儿 `.done` 恢复逻辑。

### 4.2 锁与文件边界

- `storage/lock.ts` 用原子 `mkdir` 获取归档锁，`owner.json` 标识持有者，守护心跳续期并按代际复核持有权；过期抢占走唯一 rename，释放先移走 owner 再清理，避免误删新持有者。
- `storage/paths.ts` 与 `containment.ts` 把根目录策略、词法包含性与 `realpath` 真实路径结合，拒绝符号链接／junction 越界写入。磁盘 I/O 使用同目录临时文件 + 原子 rename 的 `atomic.ts`；Windows 目录项持久性仍受平台能力限制。
- 命中写入、收件回执、自动任务等辅助锁与归档锁分离，锁忙时在预算内重试或降级，不让旁路写入拖垮对话。

### 4.3 会话内失败语义

| 组件 | 失败时行为 |
| --- | --- |
| 受管事务 | 回滚／恢复；不确定状态保留日志，不盲目覆盖。 |
| 自动提取 | 持久化缓冲与水位，忙/无输出/模型错误计原因并有上限重试；不阻塞回答。 |
| 自动召回 | 语义／遥测／日志异常隔离，确定性路径或跳过；错误记录不含敏感正文。 |
| 遥测／运行日志 | 尽力写入，失败不影响主工具或记忆写入。 |
| 备份／恢复 | 恢复先全量校验哈希再替换；失败回滚并保留快照与不完整提示。 |

## 5. 召回与联想

### 5.1 两段式结构

```mermaid
sequenceDiagram
  participant U as 用户消息
  participant H as Harness pre-step
  participant I as 目的门控
  participant R as 确定性排序 + 可选矢量
  participant P as 预算规划/渲染
  participant M as 模型
  participant T as memory_recall / read_entry / use
  U->>H: 当前消息 + 历史
  H->>I: 仅当前真实用户内容与派生历史
  I-->>H: need/purpose 或 skipped(no_memory_need)
  H->>R: 需要时按目的查询
  R->>P: 高置信候选 + 置信/溢出来源
  P-->>H: 紧凑联想卡（≤档位预算）
  H-->>M: 注入上下文
  M->>T: 需要细节时第二段读取/分页
  M->>T: 确认实际采纳后 memory_use 回执
```

**第一段在模型接手前完成**（`adapters/harness.ts`、`core/associative.ts`、`core/associative-semantic.ts`）：目的分类决定是否值得回忆；`selectRecall` 的确定性结果再经置信、强度、衰减、置顶、近重复／新旧冲突与本地向量信号校准。高置信且通过门控才进入紧凑卡；寒暄、无锚点、纯执行命令、新主题等可以 0 注入并记录原因。

**第二段是显式模型工具**（`plugin/tools.ts`）：`memory_recall` 按默认 3 条/约 800 Token、标准最多 8/约 1500、弹性最多 12/约 2400（硬顶 3000）渐进分页，游标可取全；`memory_read_entry` 按默认约 1200、标准约 4800、弹性最多 9600 Token 返回整条并可续读；返回带截断、更多标记和提示。工具只读，不写命中也不强化。

### 5.2 确定性检索核心

- `core/tokenize.ts` / `text-match.ts` / `retrieval.ts` / `ranking.ts` / `recall.ts`：按文字种类分词、语料文档频率 IDF、标签 exact/prefix、摘要门槛与槽位、时间窗并集、动态摘要上限、短语真实边界与符号标签等规则统一在一个排序入口。
- `core/continuation.ts` 把当前句剥离承接词、礼貌词、泛化动作与指代后判断“纯承接”或“含新具体内容”：纯承接才在历史候选中保守分层；新主题只查当前，历史仅能在当前合格候选间调序。
- `core/decay.ts` 定义半衰期与保留类型倍率（置顶／偏好／普通／易失），`plan-hour.ts`、`capacity.ts`、`archive.ts` 分别负责状态转换、容量与整轮归档计划。

### 5.3 本地语义增强

- `core/embedding.ts` 通过 ONNX Runtime CPU 运行本地 `bge-m3-int8`（1024 维），模型目录与运行时都可外置；仓库配套 `docs/EMBEDDING.md`。运行时失败统一映射稳定错误码并退到确定性路径。
- `core/semantic-index.ts` 只为 `topic + summary + tags` 建向量，不读正文；内容哈希（模型 id + 版本 + 文本）决定复用与失效。内存 LRU（默认 6000）外可写磁盘缓存，只存 id→哈希+base64(float32)，不含原文；损坏缓存丢弃重建。
- `core/associative-semantic.ts` 是可选桥接：只有索引已就绪且有覆盖时才在短预算内查询，超时／缺模型／缓存未齐则降级；宿主启动后台预热，不在请求临界路径加载大模型。

### 5.4 实际用过才强化

- 自动注入／工具返回只代表“出现过”，不自动加 `rep`。
- `memory_use` 是轻量显式回执：校验 id 仍存在后写脱敏使用回执，并把 `confirmed` 命中排入命中管线；未知 id 忽略并如实计数。`adapters/usage-feedback.ts` 另做保守本地归因（回答必须复现独有证据且无歧义），同样归为确认使用。
- 小时归档的 `aggregateHits` 只聚合 `confirmed` / `used` 阶段，按 `rep_per_hour_cap` 与 `rep_cap` 强化，`injected` 仅保留追踪价值。强化不直接改正文内容。

## 6. 维护生命周期

### 6.1 整点归档与补跑

- `plugin/scheduler.ts` 对齐 UTC 整点、单飞防重入，启动时在锁内先恢复再补跑 cursor 之后的小时（最多 48 个历史小时）；墙钟与单调时钟双采样检测跳时，异常时写报告但不误消费命中或推进 cursor。
- `storage/archive-run.ts` 的一轮流程：取锁 → 读 INDEX/双正文/pending → 重放 pending 与准入 → 聚合确认命中与强化 → 状态／容量计划 → 单事务写 INDEX、正文、pending、回收站、报告与审计 → 写配额账本 → 消费命中分片并清理旧分片 → 释放锁。
- 衰减按半衰期与保留分类驱动热→冷→回收站；置顶、保护期和显式优先级在转换守卫中保留。失败不推进已完成标记，下次可重试。

### 6.2 容量、熔断与满库缓冲

- 默认总容量 1800（面板五档 1000/1800/2600/3400/4200），热区上限按容量比例推导，冷区上限由总容量减热区推出。
- 移冷／自然删除有单轮熔断上限并顺延超限额，告警进入报告与日志；容量回收、冷区 trim 与满库缓冲共享单轮预算 `max(20, ceil(5% × capacity))`，避免多通道叠加放大删除。
- 满库时优先回收受保护的合格冷区条目腾出缓冲；全是置顶／保护期时保持准入暂停而不是越界删除。

### 6.3 真回收站与审计

- 自然到期、容量回收、冷区修剪、手工回收、相似整合被并掉的条目都先写 `trash/trash.json`，与 INDEX／正文更新在同一事务；回收站不占活跃容量。
- 满 `trash_days`（默认 30）后清理才永久删除；面板工具支持列出、按 id 恢复、经确认按 id 彻底清除。恢复回热区并刷新最近强化时间，保留主题／摘要／标签／正文／置顶与原 `rep`。
- `reconcile.log` 逐条记动作、id、主题、时间、原因，不含正文。备份、恢复与迁移把回收站作为受管文件一致处理。

### 6.4 相似整合、手工清理与保留期

- 每日启动第一次在自动导入之后运行 `consolidate-run.ts`：IDF 加权相似簇只做确定性取舍（保留原文、合标签、不生成新文本），被合并项进回收站并写审计。
- 手工 `POST /plugins/dsh-memory/reclaim` 在同一归档锁内先强制整合、再在单次约 5% 预算内腾空并向回收站移动；并发拿锁失败返回 409 与已提交进度，便于面板区分“已部分完成”。
- 保留期清理只处理插件自己产生的历史备份、消费／隔离命中、回执、事务日志、过期回收站项，不碰活跃 INDEX／正文；对未消费命中使用 cursor 水线保护。

### 6.5 外部导入、提取与迁移

- **自动提取**：会话事件逐条入内存缓冲（重启后从已保存历史补录），回合结束 `agent/turn-stopping` 强制结算一次，空闲定时器兜底；水位、重试和缓冲落 `.extract.json`，候选经长度、保留词、敏感模式、去重与配额过滤。`auto_confirm` 默认直接写正式库，显式关闭后进 `inbox.md` 等确认。
- **导入**：`import/sources.ts` 只读发现 DSH 原生与其他工具 Markdown 记忆；`import/apply.ts` 把可导入候选合并成一次批量准入，跳过 `.import-ignore.json` 指定的源／主题；额外根必须位于显式白名单。自动导入与整合按日标记，失败或未完整成功不写完成标记，下次重试。
- **迁移／备份**：`storage/backup.ts` 持有归档锁生成带哈希 manifest 的目录快照；恢复先校验全部文件再替换，失败回滚。`storage/relocate.ts` 只复制到白名单目标、检查非嵌套且为空、逐文件核对哈希，原目录保留为备份，需修改配置并重启 DSH 生效。

## 7. 可观测性

### 7.1 调用追踪与 Token 口径

- `core/telemetry.ts` 以真实会话的不可逆短哈希 + `turnId` 聚合，每次调用以 `callId` 幂等；事件追加到 `<root>/.runtime/telemetry-YYYY-MM-DD.jsonl`，默认保留 30 天，单文件约 1 MiB 轮转、总量约 32 MiB 上限，坏行跳过。
- 估算 Token = 实际自动注入的完整记忆块（含 wrapper／提示）＋记忆工具参数 JSON 与返回文本＋回执／日志工具自身；**不是**整段系统提示、普通聊天或常驻工具 schema，也不是提供方账单值。
- `GET /plugins/dsh-memory/telemetry?days=&limit=&before=` 只读同源聚合；查询预览脱敏截断，不向遥测写入正文、回答或密钥。恰好 3000／6000 按“未超阈值”，`>3000` 黄、`>6000` 红；合计与单次分别判定并取较严重级别。

### 7.2 运行日志与使用回执

- `core/runtime-log.ts` 写 `<root>/.runtime/plugin-YYYY-MM-DD.jsonl`（默认 14 天、1 MiB 文件／16 MiB 总量）；只保留事件码、类别、计数、id、原因等，统一经 `privacy.ts` 脱敏截断，敏感键整键丢弃，绝对根路径替换。旧 `.debug.log` 仍保留为兼容镜像。
- `memory_logs` 供模型按 level/category/cursor 查询，默认 20 条约 800 Token、上限 50 条约 2000，超出预算优先保留 warn/error 与最新；它是只读工具，不自动注入、不强化、不再写一份日志调用记录。
- 使用回执在 `.runtime/used-*.jsonl`（约 30 天），本地归因明细在 `.runtime/usage/usage-*.jsonl`；只含 id、来源、时间与脱敏短证据。`runtime-store.ts` 统一处理目录包含、日期分片、轮转、保留与失败隔离。

## 8. HTTP 接口与模型工具面

### 8.1 HTTP 路由

浏览器面板通过同源路由工作：`webServer` 注册 `status`（精简索引＋待确认＋容量＋外观）、`config`（行为与外观读写）、`entry`（单条完整内容，只读 GET）、`telemetry`（追踪聚合，只读 GET）、`inbox`（候选接受／拒绝）、`extract`（手动提取 POST）、`reclaim`（整合清理 POST）和文件夹选择辅助路由 `pick-folder`。除测试替身等无 Host 场景外，只接受回环 Host 与回环 Origin，拒绝 DNS rebinding 与跨源读取；写路由限制方法、请求体大小并校验参数，错误消息不回显根路径或文件内容。

### 8.2 模型工具（14 个）

| 工具 | 语义 |
| --- | --- |
| `memory_remember` | 写入候选项；受敏感扫描、格式校验、配额与事务保护。 |
| `memory_recall` | 确定性＋可选语义检索，渐进预算、游标分页；只读。 |
| `memory_read_entry` | 按 id 读整条正文＋理由，预算内分段续读；只读。 |
| `memory_use` | 确认实际采纳了哪些 id，写回执并排队确认命中。 |
| `memory_logs` | 查询脱敏运行日志，只读、预算截断。 |
| `memory_status` | 规模统计与近 24 小时告警计数，不返回正文，不进入调用 Token 追踪。 |
| `memory_trash_list` / `memory_trash_restore` / `memory_trash_purge` | 列出、恢复、按明确 id 且确认后彻底清除；不隐式批量。 |
| `memory_import_scan` / `memory_import_apply` | 只读扫描外部来源；按白名单、忽略规则批量准入。 |
| `memory_relocate` | 白名单目标复制＋哈希核验，原目录保留，重启后切换。 |
| `memory_backup` / `memory_restore` | 锁内一致备份、全量校验后恢复；覆盖性恢复需明确确认。 |

此外“自动归档、自动导入、自动召回、自动提取、自动整合”是宿主生命周期中的后台能力，不依赖模型显式调用工具。

## 9. 浏览器面板架构

`client.js` 是单文件插件脚本，用 `React.createElement` 与内联样式表实现，不引入 UI 第三方运行时依赖。

| 组件／区域 | 职责与状态 |
| --- | --- |
| `MemoryPanel` | 顶层数据加载、视图模式切换（`bento` / `nebula` 仍使用原 localStorage 键）、夜穹星图与 Bento 仪表盘互斥显示、配置与收件动作编排；`useCallback` 刷新只重读状态与配置。更新由 DSH 原生插件页承担，面板不再检查 GitHub Release 或打开外部更新链接。 |
| 夜穹星图（`SkyView` → `skyCreateEngine` / `skyCreateRenderer`） | 主星图：WebGL2 背图 + 实例化星点、2D 关系线层；纯数据模型 `skyBuildDataset` / `skyRankRelated` / `skyBuildStarBuffer` 负责确定性五域星位、真实条目分类注入、最多 4200 条、星链排序与 GPU 缓冲；`SkyView` 是 React 薄壳与记忆卡、右上工具栏（复位/刷新/设置/仪表盘），中英文与 ARIA 独立本地化。2.8.1 移除了左上 HUD、底部仪器坞（减星滑块/星座线开关/复位）与操作提示，工具栏改为 Atomic · Copy Button（`copy-morph.html`，MIT）改写的胶囊按钮。模型与引擎全部内联在 `client.js`，无运行时依赖。 |
| 经典星图回退（`createAtlas`） | 原 Canvas 2D 星图保留；当浏览器无 WebGL2、着色器/背图初始化失败或 `webglcontextlost` 时，`MemoryPanel` 自动切回旧星图节点，双视图入口、主题与设置/待确认弹层保持可用。 |
| `BentoView` | Observatory 卡片式总览：容量环、置顶、近 7 天新增、标签分布、存储位置、记忆强度、日历、记忆索引入口、告警与清理。滚动层使用普通块流、稳定滚动槽与显式间距，读数或输入变化不触发整页卡片重排；CSS 容器查询适配窄屏。 |
| `MemoryCalendar` / `MemoryExplorer` | 日历热力与整库索引；按语义类别或状态分组、时间视图、排序、搜索、长摘要展开；模态焦点陷阱与 Esc 归还。2.9.0 起索引条目 `content-visibility: auto`，摘要进入视口附近才测量高度；侧轨跳组逐帧按实际行高对齐，用户滚动或点按即停止自动移动。 |
| `MemoryTelemetry` | 调用追踪仪表盘：KPI、类型／时间筛选、CSS 堆叠柱趋势与 3000/6000 参考线、逐轮展开逐次调用、分页加载、空/错/加载态；最近对话默认展开、可折叠，折叠时 `inert`；活动轮次每 8 秒软刷新，页面重新可见时补刷。 |
| 记忆详情交互 | 2.7.0 在每次调用卡片的“关联记忆”中把 id 做成原生按钮；点击按需 GET `/entry?id=`，在当前调用下方展开正文、理由、标签、更新时间。支持加载、404 缺失、失败重试、切换编号、折叠联动、Esc／关闭按钮与焦点归还；旧请求 abort，迟到响应不覆盖新选择。 |
| 设置／待确认 | 设置读取 `.settings.json` 语义并提示重启；待确认项通过 `/inbox` 裁决。2.9.0 移除面板内的 GitHub `releases/latest` 检查、更新横幅/稍后提醒与外链，面板不再发起更新网络请求。更新由 DSH 插件页依据插件索引中的固定提交完成：`updateBundle` 先移除旧副本、安装新提交，失败时恢复旧版。 |

五套主题（paper、linear、vercel、raycast、sentry）通过 `.dmxb[data-theme]` 的 CSS 变量提供表面与调用分类色；文案由内置 `DICT.zh` / `DICT.en` 与 `locale/*.json` 保持一致，自检会验证 `t()` 用到的键都有中英文。夜穹星图固定采用近黑冷银夜空底色（与仪表盘主题解耦，避免浅色主题冲淡星场），而设置/待确认弹层仍继承根节点 `.dmx[data-theme]` 的宿主主题变量；`SkyView` 用自有 `SKY_TEXT` 字典切换中英文并设置根 `lang`。`prefers-reduced-motion` 下停用 CSS 过渡/动画、星点闪烁与灰雾时间项；夜穹在引擎初始化与卸载时注册/中止 `AbortController`、取消 RAF、断开 ResizeObserver、删除 WebGL 资源并主动释放上下文，避免反复切换视图耗尽上下文或留下全局监听。完整正文仅作为 React 节点渲染，不把记忆里的 HTML 标签解释为 DOM；星图条目只取 `/status` 的精简视图，不新增真实库读取路由。

## 10. 安全、隐私与信任边界

1. **本机文件是权威数据**：插件不把整库发给模型或外部服务；模型只看到被选中的紧凑线索或被请求的条目。
2. **路径白名单优先**：额外导入根与迁移目标默认拒绝，只有配置显式列出且通过包含性／链接检查才放行；网络盘、同步盘默认不安全，`allow_unsafe_root` 是用户知情后的显式风险开关，不消除锁假设。
3. **内容安全是尽力而为的规则层**：`validation.ts`／`scan.ts` 做长度、保留字符与敏感模式过滤，降低误存凭据概率，但不是完整的 DLP；用户仍不应把真正密钥写入长期记忆。
4. **日志与遥测最小化**：结构化事件不写正文、完整问题、回答、密钥或根路径；会话 id 用短哈希，查询预览整体脱敏敏感片段；回执只存 id 与短证据。
5. **浏览器同源与文本转义**：面板 route 拒绝外部 Origin／非回环 Host，下载响应使用 `no-store`；不依赖 HTML 拼接，未知服务端字段先做形状投影。
6. **破坏性动作显式化**：清空式回收、彻底清除、恢复备份等需要明确确认／指定 id；回收站保留期与备份使普通移除可逆。

## 11. 构建、测试与发布

| 命令 | 作用 |
| --- | --- |
| `npm run typecheck:ts` | `tsc -p tsconfig.json` 纯类型检查（严格选项、NodeNext）。 |
| `npm run build:ts` | 编译到 `dist/`、生成声明并修正声明导入扩展名。 |
| `npm run verify` | 发行自检：每个 JS 有声明、声明导入存在、导出对齐、非可选模块可导入、`client.js` 与 `lib/client.js` 一致、locale 覆盖、exports 目标存在、版本对应 tarball 存在。 |
| `npm test` | Node 内置测试 runner，当前 71 个文件、586 条测试。 |
| `npm run check` | verify + 全量测试。 |
| `npm pack` | 生成 `dsh-memory-<version>.tgz`；npm 包包含 `dist/`、浏览器端拷贝、locale、docs、verify 脚本、测试、LICENSE 与 `vendor/embedding` 离线运行时；不包含模型权重。 |

开发仓库保留 TypeScript 源码、测试与可读浏览器脚本；发行仍生成 npm 格式 tarball，但本机 DSH 的正常安装与更新走插件索引中的 Git 固定提交，由 DSH 原生插件页管理。发布前需保证 `package.json`、语言包、README、dist、浏览器两份拷贝与 tarball 同步；`.gitignore` 排除 `node_modules/`、`history/`、tgz、日志、补丁与临时预览。

测试覆盖核心算法、格式与状态机、并发锁与恢复、事务回滚、备份／回收站、自动提取、导入、性能、召回校准、可观测性与面板；部分浏览器纯函数直接从 `client.js` 提取到 VM 测试。2.7.0 另以真实 Chromium 对 390/560/820/993 宽度、中英文、五主题对比度、加载／缺失／失败重试和焦点归还做验收。2.8.0 的 `feat-2.8-night-sky-model.test.mjs` 直接从 `client.js` 的 `<sky-model>` 区块抽取纯函数，覆盖任意类别偏斜、空/重复/非法条目、4200 上限、坐标唯一与有限、刷新前缀稳定、星链仅选可见项、GPU 缓冲与条目索引一致，以及生产区块不含样例/真实快照；真实 Chromium 夹具进一步验证减星后点击拾取、相机/键盘/触控、弹层焦点与降级。2.8.0 安装包还安装到桌面 profile 并空闲重启，运行日志确认 `plugin.start version=2.8.0`、无启动后 error；真实 DSH 窗口在 363 条真实记忆上完成星场渲染、键盘 `]` 选星与真实记忆卡/星链展示。2.8.1 的 `feat-2.8.1-night-sky-chrome.test.mjs` 静态校验新工具栏顺序、被删 HUD/仪器坞/提示不进入 `SkyView` 渲染树、Atomic 胶囊按钮的按压/窄屏/减弱动态规则及两份客户端一致；真实 Chromium 对桌面与窄屏验证圆角、44px 触控尺寸、复位回正、键盘选星和设置/待确认入口，安装后以运行日志确认 `plugin.start version=2.8.1`。2.9.0 将仪表盘升级为 Observatory 外观，主滚动区改为块流、索引条目启用视口懒排版与摘要延迟测高；`feat-local-ui-observatory.test.mjs`、`feat-memory-panel-perf.test.mjs`、`feat-trace-list-fold.test.mjs` 与 `feat-native-plugin-update.test.mjs` 分别锁定主题/组件、重排与懒测高/跳组、最近对话折叠、移除面板内 GitHub 更新出口；全量 70 个文件、583/583 通过。2.9.1 在实际 DSH 插件页更新中确认：Windows 上已加载的 `onnxruntime-node` 原生文件会阻塞 `pnpm remove`；`fix-2.9.1-hot-update-runtime.test.mjs` 锁定运行时复制到 `~/.dsh/memory-runtime/embedding-v1` 后再从包外加载，全量 71 个文件、586/586 通过。

## 12. 架构取舍、残余风险与技术债

### 12.1 已确认的取舍

- **Markdown + 行式记录而非数据库**：换来可读可迁移和零服务依赖，代价是整文件重写、手工改动需要遵守格式，检索索引需从文件重建。
- **本地进程锁而非分布式共识**：对单机单写者足够；同步盘和多设备并发写不在保证范围，只能默认拒绝或让用户显式接受风险。
- **模型只表达不改写**：降低幻觉污染原文的风险，整合只能取舍不能总结润色，因此相似条目的可读性依赖原候选质量。
- **语义只作增强**：模型与矢量索引体积大（模型约 558 MB）且冷启动慢，因此外置、后台预热、缓存可丢弃，失败不影响确定性路径。
- **可观测但不计费精确**：Token 是插件归属估算，能定位哪轮／哪次调用膨胀，但不是提供方账单；遥测最多保留 30 天。
- **无前端构建器**：单文件运行时简单、可被宿主直接加载，但大型客户端脚本的可维护性弱于带类型与打包的前端工程。

### 12.2 残余风险

- **召回精度仍非理想**：离线真实库校准中，误注入条目占比降至约 19.6%（确定性）／20.7%（语义）仍高于理想目标，主因同名实体、通用标签与短查询歧义；确定性通道在部分长尾正例的覆盖率也可能低于基线。相关评测样本有限（33 主样本＋4 冲突对）且非唯一金标，不能外推到所有用户。
- **语义路径有资源门槛**：首次加载约 1–2 秒、常驻内存约 0.8 GB，首次建较大库缓存耗时更长；未就绪时系统自动变回确定性召回，效果与延迟波动是预期行为。
- **根目录安全依赖环境**：`allow_unsafe_root` 开启或外部工具直接改文件可能绕过插件一致性假设；插件无法防止宿主外进程破坏格式或同时写库。
- **内容隐私边界非形式化**：敏感模式与脱敏针对常见凭据形态，不能保证识别所有秘密；完整记忆正文会在模型按需 tool read 时进入该轮上下文，这是有目的深读的固有属性。
- **Windows 原子持久性**：原子 rename 防止半写可见，但目录 fsync 与断电场景未做完整形式化保证；真实坏盘／掉电恢复仍有残余风险。
- **自动提取质量依赖宿主模型**：模型误判、重复提取或不可用都影响体验；水位和配额限制影响范围，但无法证明抽取语义完全正确。
- **WebGL2 星图的资源与兼容边界**：夜穹需要 WebGL2；缺失或上下文丢失会回退经典星图但视觉不同。背图为内嵌约 0.5 MB data URL，首次使用需要解码并上传 GPU；4200 颗星的实际帧率取决于显卡、面板尺寸与省电策略，软件渲染/无头环境会明显偏慢。模型坐标布局为展示层确定性映射，不代表记忆的真实时间/语义距离；超过 4200 条只展示强度最高的 4200 条。

### 12.3 技术债与演进方向

1. **可维护性**：`client.js` 与 `lib/client.js` 保持逐字节一致且夜穹区块内联后单文件约 1.25 MB（含背图 base64）；改动需同步或通过脚本生成两份拷贝。后续可考虑在保留无构建运行产物的前提下，把内联源拆成模块化源文件并用脚本生成产物，降低同步风险。
2. **类型与契约边界**：浏览器端是原生 JS，仅靠 verify 的语法、locale 与 VM 提取测试；可逐步为面板纯函数和响应投影增加类型检查或 JSDoc 校验。
3. **可观测性口径**：Token 是估算值，面板标签应持续注明“估算”；可增加真实模型用量对账选项，但需避免上传隐私数据。
4. **存储可伸缩性**：1800 条设计与全文件事务适合个人长期记忆；更大规模需分片索引／增量事务，当前不推荐无限提高容量档位。
5. **召回评估集**：当前私有离线集规模小且标签由本地构造，后续应在不泄露真实正文的前提下扩充脱敏多类型评测，持续跟踪误注入和漏召回。

---

维护本文的原则：**先改代码与测试，再同步架构**。若某模块职责、路由、受管文件或预算口径变化，应在同一提交更新本文与 README 的验证数据。
