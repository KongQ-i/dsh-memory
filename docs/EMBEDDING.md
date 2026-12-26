# 本地语义向量增强（embedding / semantic index，2.6.0）

本地、离线、可降级的两段式联想召回语义通道：把记忆条目的 `topic + summary + tags` 在本机用 ONNX 模型编码成向量，
查询时只编码查询文本，按余弦相似度给出候选及阈值/混合打分所需数据。**不调用任何外部 API，不发送记忆或查询；
不默认读取正文 value/reason；不修改传入条目、不写真实记忆库。**

| 模块 | 作用 |
|---|---|
| `src/core/embedding.ts` | `LocalEmbeddingEncoder`：惰性加载 ONNX Runtime + 本地模型、批量编码、超时/中断/资源保护、`status()/warmup()/unload()`、可识别错误 `EmbeddingUnavailableError` |
| `src/core/semantic-index.ts` | `SemanticIndex`：条目文本/内容哈希、内存 LRU + 磁盘向量缓存、增量失效、`build()` 有界批构建、`query()/tryQuery()` 语义候选、混合/阈值参数 |
| `test/fix-2.6-embedding.test.mjs` | 10 个 fake encoder 用例（契约、缓存/失效/落盘、LRU、阈值/混合、失败降级、超时/Abort、批构建/续建、缺模型/禁用、哈希、默认单例） |
| `test/fix-2.6-embedding-real.test.mjs` | 真实 bge-m3-int8 smoke（模型存在时运行，缺失自动 skip）：加载、归一化、中文/中英/英文排序、阈值门控、混合打分、缓存复用、`unload` |

## 1. 选型结论：bge-m3-int8（ONNX Runtime CPU）

同一套合成评测集（40 条记忆、44 个中文/中英混排/英文正例查询、8 个无关负例；`D:/ai/DSH/work2/dsh-memory-fix-2.6/embedding-poc/eval-set.json`），
在本机 i5-12500H / 16GB 上以相同 tokenizer+CLS/mean 池化口径实测（原始候选模型脚本 `bench-one.mjs`）：

| 模型（int8 ONNX，hf-mirror 的 Xenova/onnx-community 转换） | 维度 | 正例 top1（总/中文/中英/英文查中文） | MRR | 正例 top1 相似度最低 | 负例 top1 相似度最高 | 查询 p50/p95 | 索引 ms/条 | 峰值 RSS（40 条索引） |
|---|---|---|---|---|---|---|---|---|
| **bge-m3-int8（选用）** | 1024 | **0.9545** / 0.9394 / 1.0 / **1.0** | **0.9697** | 0.4837 | **0.4657** | 117.6 / 143.8 ms | 24.7 | 1010 MB |
| bge-small-zh-v1.5-int8 | 512 | 0.9091 / 0.9394 / 0.8571 / 0.75 | 0.9413 | 0.4072 | 0.5583 | 1.1 / 1.5 ms | 1.8 | 166 MB |
| multilingual-e5-base-int8 | 768 | 0.8864 / 0.8485 / 1.0 / 1.0 | 0.9275 | 0.7704 | 0.8422 | 5.4 / 11.3 ms | 9.7 | 665 MB |
| bge-base-zh-v1.5-int8 | 768 | 0.7045 / 0.7273 / 1.0 / 0.0 | 0.7849 | 0.7052 | 0.8033 | 5.7 / 7.5 ms | 8.9 | 239 MB |

（BGE 加官方查询指令反而下降：small 0.8409、base 0.5227，因此档案里 `queryPrefix` 为空；E5 使用 `query: `/`passage: ` 前缀。）

**为什么选 bge-m3-int8**：用户要求效果优先。它是唯一在纯中文、中英混排、英文查中文三类都 ≥0.94 且综合 MRR 最高的候选；
更重要的是**相似度尺度可分**：8 个负例 top1 最高 0.4657，44 个正例 top1 最低 0.4837（用 1800 条含干扰语料的模块实测为 0.4803），
在 **0.47~0.48** 附近一个阈值即可把合成负例全部挡掉（0.48 时 8/8 负例被门控、正例语义单独漏 1 条边界样本，可由确定性通道补回）。
e5-base 虽然快且跨语言好，但负例最高 0.8422 已高过正例最低 0.7704，无法只靠语义阈值"宁缺毋滥"；e5 需要 RRF/低权重才可用。
代价：bge-m3 内存约 0.8GB、单次查询约 50~150ms（受机器负载波动）、1800 条首次索引较慢（见第 6 节）。
需要轻量部署时可把 `DSH_MEMORY_EMBEDDING_PROFILE` 设为 `bge-small-zh-v1.5-int8`（23MB、166MB RSS、中文强、跨语言弱、阈值需重校准 ~0.55/0.6）。

## 2. 模型文件（D 盘约定目录）

- 默认模型根：`D:/ai/DSH/data/models/dsh-memory`；默认档案目录：`D:/ai/DSH/data/models/dsh-memory/bge-m3-int8/`
- 目录内容（仅需以下文件即可运行，总计 **558.44 MB**，其中 ONNX 权重 568,479,395 字节 ≈ 542.14 MiB）：

| 文件 | 字节 | SHA-256 | 校验来源 |
|---|---|---|---|
| `onnx/model_int8.onnx` | 568479395 | `2237f770aad5c71bbc1fc2d361a57f9a37400574cc9eff32626f0cdb49234730` | HF LFS oid |
| `tokenizer.json` | 17082799 | `249df0778f236f6ece390de0de746838ef25b9d6954b68c2ee71249e0a9d8fd4` | HF LFS oid |
| `config.json` | 658 | `70dae5884ced999af00244f776ac9eaa71538d68497d3d6a6091e0318cd32905` | 下载后计算 |
| `tokenizer_config.json` | 1203 | `b87c8703482b0300d3da30e201519aa641f6a450f5eb5bf1e624afbf70c74d80` | 下载后计算 |
| `special_tokens_map.json` | 964 | `8c785abebea9ae3257b61681b4e6fd8365ceafde980c21970d001e834cf10835` | 下载后计算 |
| `manifest.json` | 元数据 | （含每个文件 sha256、size、来源 URL、commit、license） | — |

- 来源：Hugging Face 仓库 `onnx-community/bge-m3-ONNX`，commit `25b9af8e87a38eb120cfe87125383677b9cd309e`；上游模型 `BAAI/bge-m3`；许可证 **MIT**。本机直连 `huggingface.co` 失败，经镜像 `hf-mirror.com` 下载；`onnx/model_int8.onnx` 与 `tokenizer.json` 的 sha256 与 HF tree API 返回的 LFS oid 一致。
- 复现下载：`node D:/ai/DSH/work2/dsh-memory-fix-2.6/embedding-poc/fetch-models.mjs bge-m3-int8`（脚本对每个模型生成 `manifest.json`；LFS 文件按 LFS oid 校验 sha256，重试 4 次、先写 `.part` 再改名）。
- 同目录下的对比模型（可删，不影响默认）：`bge-small-zh-v1.5-int8/`（23.3MB）、`bge-base-zh-v1.5-int8/`（98.2MB）、`multilingual-e5-base-int8/`（286.4MB）。
- **模型不打进 npm 包**（`package.json.files` 未含模型）；安装/首次部署时需把模型目录放到上述 D 盘路径，或在部署脚本里调用 `fetch-models.mjs`。分发离线包时请一并附带 `bge-m3-int8/`（558MB）与其 `manifest.json`。

### 路径解析优先级（`LocalEmbeddingEncoder`）

| 来源 | 说明 |
|---|---|
| 构造参数 `modelDir` | 精确模型目录（最高优先级） |
| 环境变量 `DSH_MEMORY_EMBEDDING_MODEL_DIR` | 精确模型目录 |
| 构造参数 `profile` / 环境变量 `DSH_MEMORY_EMBEDDING_PROFILE` | 档案 key：`bge-m3-int8`（默认）、`bge-small-zh-v1.5-int8`、`bge-base-zh-v1.5-int8`、`multilingual-e5-base-int8` |
| 环境变量 `DSH_MEMORY_MODEL_ROOT` | 模型根目录；默认 `D:/ai/DSH/data/models/dsh-memory`（D 盘不存在时回退 `<pluginRoot>/models/`） |
| 环境变量 `DSH_MEMORY_EMBEDDING_DISABLED=1` | 直接禁用（`DISABLED`），不加载任何运行时/模型 |
| `DSH_MEMORY_EMBEDDING_CACHE` | 向量缓存文件路径；`off`/`none`/`memory` 表示仅内存缓存 |
| `DSH_MEMORY_RUNTIME_CACHE` | 外部运行时缓存目录；默认 `~/.dsh/memory-runtime/embedding-v1`（2.9.1） |

未显式给 `profile` 的自定义目录按目录名识别（含 `bge-m3`/`e5`/`base-zh`/`small-zh`，否则默认 bge-m3 档案）。`threads` 默认 `min(8, 可用核数)`，`batchSize` 默认 8（m3）/16（base、e5）/32（small），`maxTokens` 512，单次 `embed` 文本数上限 2048，加载前要求可用内存 ≥ 512MB（m3；不足抛 `RESOURCE`）。

## 3. 运行时依赖与离线分发

> **2.9.1 当前实现**：运行时只随包分发在 `vendor/embedding/node_modules`，`package.json` 已不再声明 `onnxruntime-node` / `@huggingface/tokenizers` 依赖，因此也不会在 DSH 更新时触发原生构建脚本审批。首次加载把三个包复制到 `~/.dsh/memory-runtime/embedding-v1/node_modules`，再从包外缓存加载，避免 Windows 上 `pnpm remove` 被已加载的 DLL 阻塞。下面是 2.6.0 引入依赖时的历史记录。

2.6.0 曾加入（pnpm 精确版本）：

```json
"dependencies": {
  "@huggingface/tokenizers": "0.3.0",
  "onnxruntime-node": "1.30.0"
}
```

安装命令（本机运行时 Node 24.22.3 + pnpm 11.28.5）：

```powershell
node C:\Users\yanhan\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe ^
  C:\Users\yanhan\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs ^
  add onnxruntime-node@1.30.0 @huggingface/tokenizers@0.3.0 --save-exact
```

- `onnxruntime-node` 是 N-API v6 原生模块，包内自带各平台二进制（解包约 300MB，含 DirectML/多平台；win32-x64 实际用 `onnxruntime.dll` 28.7MB + `onnxruntime_binding.node` 0.3MB）。**已在本机 Electron 44.11.5 / Node 24.22.3 / NAPI 10 实测加载并推理成功**。
- 它的 `postinstall` 只用于下载可选 CUDA 二进制（CPU 二进制已随包附带、无需联网），本仓库在 `pnpm-workspace.yaml` 里显式 `allowBuilds: { onnxruntime-node: false }` 禁止该脚本；`pnpm install --frozen-lockfile --offline` 实测 exit 0。`pnpm-workspace.yaml` 另含 `minimumReleaseAgeExclude: ['@huggingface/tokenizers@0.3.0']`（pnpm add 自动生成，供供应链策略放行）。
- `@huggingface/tokenizers` 0.3.0 是纯 JS（约 0.5MB，含 BPE/WordPiece/Unigram，读取模型自带 `tokenizer.json`），不引入 `sharp`、`onnxruntime-web` 或 `@huggingface/transformers` 全家桶。
- **离线 vendor 回退（应对 profile/tarball 安装无法从 npm 拉依赖）**：把下面 3 个包放到 `<pluginRoot>/vendor/embedding/node_modules/`，编码器在 `require('onnxruntime-node')`/`require('@huggingface/tokenizers')` 失败时会自动回退加载（也可传 `vendorDir` 或 `vendorOnly: true` 强制）：
  - `onnxruntime-node/`（仅保留 `dist`、`package.json`、`bin/napi-v6/win32/x64/{onnxruntime.dll,onnxruntime_binding.node}` 等；去掉 darwin/linux/win32-arm64 与 DirectML/dxcompiler/dxil）
  - `onnxruntime-common/`（纯 JS，约 1MB，onnxruntime-node 的运行时依赖）
  - `@huggingface/tokenizers/`（纯 JS）
  实测子集共 **28.7MB / 228 文件**（`D:/ai/DSH/work2/dsh-memory-fix-2.6/embedding-poc/vendor-test/node_modules`）；在 Electron 44 的 Node 模式与普通 Node 24 下均实测 `vendorOnly` 加载 bge-m3-int8 并推理成功（`embedding.ts` 的 `vendorOnly` 路径已跑通）。
- 风险提示：直接 `npm/pnpm install dsh-memory` 时若从 tarball 安装且无网络，`dependencies` 里的 `onnxruntime-node` 会拉取失败 → 需预装依赖或改用上述 vendor 目录 + 把依赖声明改为可选（当前保留为 `dependencies` 以便常规安装自动可用；主代理可按最终分发方式选择 vendor 优先策略）。

## 4. 模块 API 与接入示例

### `src/core/embedding.ts`

```ts
export const EMBEDDING_MODEL_PROFILES: Readonly<Record<string, EmbeddingModelProfile>>; // 4 个档案
export const DEFAULT_EMBEDDING_PROFILE = 'bge-m3-int8';
export const DEFAULT_MODEL_ROOT = 'D:/ai/DSH/data/models/dsh-memory';
export class EmbeddingUnavailableError extends Error { readonly code: EmbeddingErrorCode; }
export type EmbeddingErrorCode = 'DISABLED'|'MODEL_MISSING'|'RUNTIME_MISSING'|'LOAD_FAILED'|'TIMEOUT'|'RESOURCE'|'INFERENCE_FAILED'|'ABORTED';
export function isEmbeddingUnavailableError(v: unknown): v is EmbeddingUnavailableError;
export function toEmbeddingError(e: unknown, fallback?: EmbeddingErrorCode): EmbeddingUnavailableError;
export class LocalEmbeddingEncoder implements EmbeddingEncoder {
  constructor(options?: LocalEmbeddingEncoderOptions); // 不加载模型/运行时；仅解析路径与档案
  readonly modelId: string; readonly modelDir: string; readonly dim: number;
  embed(texts: readonly string[], options?: { kind?: 'query'|'passage'; timeoutMs?: number; signal?: AbortSignal }): Promise<Float32Array[]>;
  warmup(options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<EmbeddingStatus>; // 加载 + 跑一条预热文本
  status(): EmbeddingStatus; // { state, model, modelDir, dim, degraded, modelPresent, pooling?, lastError?, loadMs? }
  unload(): Promise<void>; // 释放 ONNX 会话（~0.8GB 内存还给宿主），下次 embed 重新加载
}
```

- 返回向量为 L2 归一化 `Float32Array`；顺序与输入一致，内部按 token 长度排序分批以减少 padding。
- `embed` 失败一律 reject `EmbeddingUnavailableError`（带 `.code`）。加载失败后 `MODEL_MISSING/RUNTIME_MISSING/DISABLED` 永久快速失败；其他加载失败冷却 `retryCooldownMs`（默认 30s）后允许重试；`status()` 不触发加载。
- 超时/`AbortSignal`：通过竞速在预算处返回 `TIMEOUT`/`ABORTED`；原生 `session.run` 不可取消，但推理串行队列会兜住已超时的调用，批间会检查中断，不会造成并发堆积。
- `batchSize` 内按长度排序；int8 动态量化下批内 padding 会让同一条文本的向量相对单条编码有约 1~2% 余弦漂移（实测 0.9797），同批同长度一致，不影响排序。索引与查询都走同一编码器，实际排序质量见第 6 节。

### `src/core/semantic-index.ts`

```ts
export interface SemanticEntry { id: string; topic: string; summary: string; tags?: readonly string[] }
export interface SemanticCandidate { id: string; similarity: number; lexical?: number; score: number }
export interface SemanticQueryOptions { topK?: number; minSimilarity?: number; timeoutMs?: number; signal?: AbortSignal;
  lexical?: ReadonlyMap<string, number> | Readonly<Record<string, number>>; lexicalWeight?: number }
export interface SemanticIndexOptions { modelDir?: string; profile?: string | EmbeddingModelProfile; encoder?: EmbeddingEncoder;
  cacheFile?: string | null; maxEntries?: number; timeoutMs?: number; buildTimeoutMs?: number; chunkSize?: number;
  logger?: (event: EmbeddingLogEvent) => void; /* 其余同 LocalEmbeddingEncoderOptions */ }

export class SemanticIndex {
  constructor(options?: SemanticIndexOptions); // 不加载模型不读磁盘
  query(entries: readonly SemanticEntry[], text: string, opts?: SemanticQueryOptions): Promise<readonly SemanticCandidate[]>;
  tryQuery(entries: readonly SemanticEntry[], text: string, opts?: SemanticQueryOptions): Promise<
    | { ok: true; candidates: readonly SemanticCandidate[] }
    | { ok: false; candidates: readonly []; degraded: true; error: { code: EmbeddingErrorCode; message: string } }>; // 永不 throw
  build(entries: readonly SemanticEntry[], opts?: { timeoutMs?: number; signal?: AbortSignal; onProgress?: (p:{total:number; indexed:number; encoded:number})=>void }): Promise<SemanticBuildResult>;
  warmup(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<SemanticIndexStatus>;
  status(): SemanticIndexStatus; // EmbeddingStatus + cache:{ memoryEntries, diskEntries, cacheFile, cacheLoaded, cacheCorrupt, lastIndex? }
  invalidate(id?: string): void; // 传 id 删单条；不传清空全部；同步落盘
  prune(activeIds: Iterable<string>): number; // 剔除不在活跃集合中的缓存，返回剔除数
  dispose(): Promise<void>; // 清内存并卸载编码器会话
}
export function createSemanticIndex(options?: SemanticIndexOptions): SemanticIndex;
export function getDefaultSemanticIndex(options?: SemanticIndexOptions): SemanticIndex; // 进程级单例
export function resetDefaultSemanticIndex(): void;
export async function semanticQuery(entries, text, options?): Promise<readonly SemanticCandidate[]>; // 失败抛错
export async function trySemanticQuery(entries, text, options?): Promise<SemanticQueryOutcome>; // 安全版
export function entryEmbeddingText(entry: SemanticEntry): string; // topic\nsummary\n标签1、标签2（不含正文）
export function entryContentHash(modelId: string, text: string): string; // sha256
```

**查询语义**
- 只编码 `topic + summary + tags`（`entryEmbeddingText`：主题≤240 字、摘要≤1200 字、标签≤24 个各≤48 字；忽略 `value/reason/file` 等其它字段）。
- 内容哈希 = `sha256(modelId + '\0' + 'v1' + '\0' + text)`；`id + hash` 相同才复用向量 → 摘要/标签更新、整合后自动重算，无需手动失效；移入回收站/删除/合并时调用 `invalidate(id)`，库裁剪后 `prune(activeIds)`。
- `similarity` 是原始余弦 [-1,1]（不随 lexical 变化）；`score` 未给 `lexical` 时等于 `similarity`，给出时为 `(1-lexicalWeight)*similarity + lexicalWeight*lexical`（`lexical` 夹到 [0,1]，缺失按 0，默认权重 0.35）。`minSimilarity` 始终按**原始 similarity** 过滤；`topK` 默认 8，按 `score` 降序（并列按 similarity 降序、id 升序）。空查询/空条目/topK≤0 返回 `[]` 且不触发编码。
- `query` 默认超时 4000ms（含补齐缺失向量与查询编码）；`build` 默认总预算 180000ms，按 `chunkSize`（默认 32）分批提交，超时以 `{partial:true, encoded, indexed,...}` 返回并保留已完成批次，再次 `build` 从断点续建（`reused` 为已完成数）。`query()` 在预算内也会补齐缺失向量并落盘进度，但条目多时首次查询建议先由宿主后台 `build()`。
- 缓存：内存 LRU（默认 6000 条）+ 磁盘文件（默认 `<modelDir>/.vector-cache/vectors-<modelId>.json`，可用 `cacheFile`/`DSH_MEMORY_EMBEDDING_CACHE` 覆盖或 `null` 禁用）。JSON 结构 `{version:1, model, dim, textVersion:'v1', entries:{id:{hash, vector:base64(float32)}}}`——**不含任何原文**。每新增 64 条或构建结束/异常时原子写盘（临时文件 + rename）；文件损坏、模型不匹配、维度不匹配自动丢弃重建（`cache.cacheCorrupt=true`）；写盘失败只降级为内存缓存（日志事件 `embedding.cache.persist_failed`，不抛错）。

### 接入示例（宿主/联想桥）

```ts
import { getDefaultSemanticIndex } from './core/semantic-index.ts'; // 编译后 semantic-index.js

const index = getDefaultSemanticIndex(); // 构造惰性；默认模型/缓存路径；host 可在启动日志里记录 index.status()
// 1) 后台预热（首次 1.1~1.8s 加载 + ~0.5s 首次推理；不要放在用户请求路径里同步等）
void index.warmup().catch(err => logger.warn('embedding.model.degraded', { code: err?.code }));
// 2) 启动/归档后后台增量构建（不写库、不改 entries；1800 条视机器负载约 45~200s，期间查询可继续用）
void index.build(entries, { timeoutMs: 600000 }).catch(err => logger.warn('embedding.index.failed', { code: err?.code }));

// 3) 自动联想/工具路径：安全查询，永不 throw；失败只记 code 并走确定性路径
const outcome = await index.tryQuery(entries, queryText, { topK: 16, minSimilarity: 0, timeoutMs: 600, signal });
if (outcome.ok) {
  // outcome.candidates: [{ id, similarity, score }]；语义强证据建议 similarity >= 0.48（真实库请先离线校准）
} else {
  // outcome.error.code ∈ MODEL_MISSING|RUNTIME_MISSING|LOAD_FAILED|TIMEOUT|RESOURCE|INFERENCE_FAILED|ABORTED|DISABLED
}

// 4) 生命周期：删除/入回收站/合并后增量失效；库裁剪后 prune；需要把内存还给宿主时 dispose()（下次查询重新加载）
index.invalidate(removedId);
index.prune(new Set(activeEntries.map(e => e.id)));
await index.dispose();
```

与 `src/core/associative-semantic.ts` 的桥接已按此契约对齐：桥接动态 `import('./semantic-index.ts'|'.js')` → `createSemanticIndex()` 无参构造 → `tryQuery(entries, text, { topK, minSimilarity, timeoutMs, signal })`。桥接默认 `timeoutMs=600`，因此**必须由宿主先 `warmup()`**（否则首次查询 600ms 内包含 1~2s 模型加载必 TIMEOUT，桥接进入 30s 冷却）；并建议后台 `build()` 预建缓存。桥接不传 `lexical`，只用 `similarity`/`score`（此时二者相等）。

## 5. 阈值与混合打分建议

- 在 40 条合成记忆 / 44 个正例 / 8 个负例上，bge-m3-int8：正例 top1 相似度最低 **0.4837**（1800 条含干扰语料 0.4803），负例 top1 最高 **0.4657**；阈值 **0.48** 时 8/8 负例为零候选、正例仅 1 条边界样本（"自动联想注入太多浪费上下文怎么办"→ m05）语义分低于线、需由确定性通道补回。
- 建议：语义通道只把 `similarity ≥ 0.48` 当强证据；0.42~0.48 只能作为提示/不作自动注入；真实库上线前用 eval 工具重新校准（不同模型/不同文本分布阈值不同：bge-small-zh 约 0.56 以上且负例仍会漏，e5 需 0.85+）。
- 混合通道：调用方把自己的词面/标签分归一到 [0,1] 作为 `lexical` 传入，按 `score` 排序即可；`minSimilarity` 仍守原始余弦下限；不传时零成本。

## 6. 性能实测（2026-12-22，本机 i5-12500H 16 核 / 15.7GB，Windows 11）

> 并行开发期间同机有其它代理的构建/测试，不同时段波动很大；下表分别标注。合成评测集与脚本均在 `D:/ai/DSH/work2/dsh-memory-fix-2.6/embedding-poc/`。

**模块端到端（`bench-module.mjs`，bge-m3-int8，1800 条 = 40 条合成目标 + 1760 条无关领域合成干扰）**

| 指标 | 实测 |
|---|---|
| 模型 warmup（加载 + 首次推理） | 1706~2167 ms（session load 1051~1356 ms） |
| 1800 条全量构建（chunkSize 32，落盘 57 次进度） | **196.9 s（109 ms/条）**；同机另一时段 246.8 s。机器空闲时原始基准 40 条全量索引 1.0 s（25.6 ms/条）→ 空闲估算约 46~60 s；标记 partial=false、indexed=1800、encoded=1800 |
| 热查询延迟（1800 条缓存命中，44 个查询） | 带阈值 p50 **138 ms** / p95 177 ms（[117.6/143.8 ms 原始基准；安静时 49.5/78.6 ms]）；小索引 smoke 为 16.6 ms |
| 磁盘缓存 | 10,009,837 字节（9.55 MB），仅 id→hash+base64 向量 |
| 新实例读缓存 | warmup 3.8 s（含加载）；`build(1800)` reused=1800、encoded=0、71 ms；首次查询 109.5 ms，随后 30 条查询 p50 106 ms / p95 153.5 ms |
| 进程内存 | 加载前 41.6 MB → warmup 后 **796.8 MB** → 构建后 759.4 MB → 查询后 830.3 MB；峰值 `maxRSS` 1718.9 MB（持续构建期间 ORT/序列化瞬时峰值；steady ~0.8GB）。可用 `unload()/dispose()` 释放 |
| 质量（同一 1800 语料，threshold 0.48） | top1 **0.9545**、top3 0.9773、MRR 0.9705；中文 0.9394，中英混排 1.0，英文查中文 1.0；8 个无关负例在 0.48 阈值下全部 0 候选；正例目标被阈值挡掉 1/44（边界例，见第 5 节） |

**真实模型 smoke（`test/fix-2.6-embedding-real.test.mjs`，6 条合成条目）**：warmup 1758 ms（load 1121 ms）；构建 6 条（冷缓存）208 ms；6 个中英/英文查询 top1 全对，热查询 p50 16.6 ms / p95 18.9 ms；3 个负例 top1 均 <0.48 且 `minSimilarity:0.48` 时为空；第二个实例读缓存后 `memoryEntries=6` 正常。

**Electron / vendor**：`D:\ai\DSH\app\DeepSeek Harness.exe`（Electron 44.11.5、Node 24.22.3、NAPI 10、x64）以 `ELECTRON_RUN_AS_NODE=1` 实测 `onnxruntime-node` 与 28.7MB vendor 子集加载 bge-m3-int8、编码混合中文文本输出 `[1,14,1024]`，加载+首次推理 1.83 s，RSS ~783 MB。

**已知限制**
- 加载峰值 ~0.8GB 常驻；首次加载 1~2s；首次 1800 条全量构建在并行负载下可能 2~4 分钟（后台执行，不阻塞对话；查询与构建共用串行队列，构建期间查询会排队——建议宿主在启动后空闲时构建，或分批 `build` 每批较小 timeout 后用 `setImmediate` 间隔）。
- int8 动态量化 + 批内 padding 约 1~2% 余弦漂移；需要绝对确定性可把 `batchSize` 设为 1（更慢）。
- 向量缓存只按 `id + 内容哈希` 判断；若宿主直接改库而不经过本模块的 `invalidate/prune`，被删除的 id 可能滞留在缓存文件（不影响正确性，只占空间，`prune(activeIds)` 可清）。
- 模型推理在 ONNX Runtime 内部线程执行；超时只放弃等待、不杀原生计算，但编码器队列保证同时只有一个推理操作，不会无限堆积。
- `onnxruntime-node` 解包约 300MB（含多平台/DirectML）且平台相关（win32-x64 已验证；macOS/Linux 需对应包二进制，本机未验证）。

## 7. 测试

```powershell
$node = 'C:\Users\yanhan\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
# 仅本模块（仓库内直接跑 src TS；安装包无 src 时自动回落 dist）
& $node --test test/fix-2.6-embedding.test.mjs test/fix-2.6-embedding-real.test.mjs
```

2026-12-22 实测：fake 10/10 通过；真实模型 2/2 通过（模型缺失时自动 skip）。`npx tsc -p tsconfig.json --noEmit` 对本模块两个文件无报错（仓库其它并行文件当时的报错不属于本模块）。

## 8. 文件清单（本模块新增/修改）

- 新增：`src/core/embedding.ts`、`src/core/semantic-index.ts`、`test/fix-2.6-embedding.test.mjs`、`test/fix-2.6-embedding-real.test.mjs`、`docs/EMBEDDING.md`
- 修改：`package.json`（dependencies + 精确版本）、`pnpm-lock.yaml`（pnpm add 更新）、`pnpm-workspace.yaml`（新增；`minimumReleaseAgeExclude` + `allowBuilds: onnxruntime-node: false`）
- 未改：ranking/tools/harness/host/clearing/client/config.ts 等业务文件
- PoC 脚本/结果/报告：`D:/ai/DSH/work2/dsh-memory-fix-2.6/embedding-poc/`（`fetch-models.mjs`、`eval-set.json`、`bench-one.mjs`、`bench-module.mjs`、`results/`、`vendor-test/`、`REPORT.md`）
