import { resolveConfig } from "../config.js";
import { validatePathSegment } from "../core/validation.js";
import { selectRecall } from "../core/ranking.js";
import { createDecayPolicy } from "../core/decay.js";
import { parseCandidates } from "../core/validation.js";
import { readIndexStatus } from "../storage/status.js";
import { readEntry, readIndex } from "../storage/repository.js";
import { rememberCandidate } from "../storage/remember.js";
import { truncateToTokens } from "../storage/tokens.js";
import { scanImportSources } from "../import/sources.js";
import { applyImportSources } from "../import/apply.js";
import { hasAnyRule, IMPORT_IGNORE_FILE, isIgnoredSource, readImportIgnore } from "../import/ignore.js";
import { relocateMemory } from "../storage/relocate.js";
import { assertAllowedExtraRoots, assertAllowedRelocateTarget } from "../security/policy.js";
import { backupLabel, createBackup, resolveBackupDir, restoreBackup, verifyBackup } from "../storage/backup.js";
const TEXT = 'text';
function text(value) {
    return [{ type: TEXT, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];
}
function schema(properties, required = []) {
    return { type: 'object', properties, required: [...required], additionalProperties: false };
}
const DEFAULT_RECALL_LIMIT = 5;
const MAX_RECALL_LIMIT = 20;
/** `memory_recall` 的 limit 归一化：正整数生效（上限 20），其余一律回落默认 5。 */
export function normalizeRecallLimit(limit) {
    return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0
        ? Math.min(limit, MAX_RECALL_LIMIT)
        : DEFAULT_RECALL_LIMIT;
}
export function createMemoryTools(root, config = resolveConfig()) {
    const status = {
        name: 'memory_status',
        description: '读取长期记忆库的规模统计（条目数、热区、冷区、置顶），不返回任何记忆内容。',
        parameters: schema({}),
        output: {
            schema: schema({
                ok: { type: 'boolean' }, root: { type: 'string' }, indexPath: { type: 'string' },
                indexExists: { type: 'boolean' },
                rows: { type: 'number' }, hot: { type: 'number' }, faded: { type: 'number' },
                pinned: { type: 'number' }, newestReinforcedAt: { type: 'string' },
                generatedAt: { type: 'string' }, problem: { type: 'string' },
            }),
            render: (_args, value) => text(value),
        },
        async execute() {
            // 工具契约只暴露规模统计：面板用的逐条星图视图（entries）不随工具返回，
            // 且必须逐字段投影，否则会被 output schema 的 additionalProperties: false 拒绝。
            const value = await readIndexStatus(root);
            return {
                ok: value.ok,
                root: value.root,
                indexPath: value.indexPath,
                indexExists: value.indexExists,
                rows: value.rows,
                hot: value.hot,
                faded: value.faded,
                pinned: value.pinned,
                newestReinforcedAt: value.newestReinforcedAt ?? '',
                generatedAt: value.generatedAt,
                ...(value.problem === undefined ? {} : { problem: value.problem }),
            };
        },
    };
    const readEntryTool = {
        name: 'memory_read_entry',
        description: '按 id 读取一条记忆的正文与摘要；正文过长时按 token 预算截断。',
        parameters: schema({
            id: { type: 'string', description: '记忆条目 id' },
            max_tokens: { type: 'number', description: `默认 ${config.deep_read_tokens}` },
        }, ['id']),
        output: {
            schema: schema({
                found: { type: 'boolean' }, id: { type: 'string' }, key: { type: 'string' },
                value: { type: 'string' }, reason: { type: 'string' }, summary: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                eventAt: { type: 'string' }, observedAt: { type: 'string' }, updatedAt: { type: 'string' },
            }),
            render: (_args, value) => text(value),
        },
        async execute(args) {
            const input = args;
            if (typeof input.id !== 'string' || input.id.trim() === '')
                throw new TypeError('id 必须是非空字符串');
            // 负数/0/非整数一律回落到默认值，避免 truncateToTokens 抛 RangeError。
            const budget = typeof input.max_tokens === 'number' && Number.isSafeInteger(input.max_tokens)
                && input.max_tokens > 0
                ? Math.min(input.max_tokens, config.deep_read_tokens * 4)
                : config.deep_read_tokens;
            const entry = await readEntry(root, input.id);
            if (entry === null)
                return { found: false, id: input.id, tags: [] };
            return {
                found: true,
                id: entry.id,
                key: entry.key,
                value: truncateToTokens(entry.value, budget),
                reason: truncateToTokens(entry.reason, budget),
                summary: entry.summary,
                tags: [...entry.tags],
                eventAt: entry.eventAt ?? '',
                observedAt: entry.observedAt,
                updatedAt: entry.updatedAt,
            };
        },
    };
    const recallTool = {
        name: 'memory_recall',
        description: '按关键词召回记忆候选；与自动召回共用同一排序、多样性与门槛。只读，不写命中、不强化，不代表已注入。',
        parameters: schema({
            query: { type: 'string', description: '要检索的自然语言片段' },
            limit: { type: 'number', description: '最多返回条数，默认 5' },
        }, ['query']),
        output: {
            schema: schema({
                items: {
                    type: 'array',
                    items: schema({
                        id: { type: 'string' }, topic: { type: 'string' }, summary: { type: 'string' },
                        strength: { type: 'number' }, match: { type: 'string' }, score: { type: 'number' },
                    }),
                },
            }),
            render: (_args, value) => text(value),
        },
        async execute(args) {
            const input = args;
            if (typeof input.query !== 'string' || input.query.trim() === '') {
                throw new TypeError('query 必须是非空字符串');
            }
            const limit = normalizeRecallLimit(input.limit);
            const entries = await readIndex(root);
            // 与自动召回共用统一检索入口：同一相关性排序、同一资格线（时间降分只影响排序、
            // 不把已合格候选二次砍掉）、同一多样性重排。工具只取前 limit 条，且保持只读：
            // 不写 hits、不改 rep/INDEX——候选不等于已注入，不参与强化（B13/B6）。
            const results = selectRecall(entries, input.query, new Date().toISOString(), createDecayPolicy(config), config);
            return {
                items: results.slice(0, limit).map(result => ({
                    id: result.id, topic: result.topic, summary: result.summary,
                    strength: result.strength, match: result.match ?? 'summary', score: result.score,
                })),
            };
        },
    };
    const rememberTool = rememberToolDefinition(root, config);
    return [
        status, readEntryTool, recallTool, rememberTool,
        importScanTool(root, config), importApplyTool(root, config), relocateTool(root, config),
        backupTool(root, config), restoreTool(root, config),
    ];
}
const importSourceSchema = schema({
    id: { type: 'string' }, origin: { type: 'string' }, path: { type: 'string' },
    format: { type: 'string' }, title: { type: 'string' }, preview: { type: 'string' },
    bytes: { type: 'number' }, entries: { type: 'number' },
    importable: { type: 'boolean' }, reason: { type: 'string' }, ignored: { type: 'boolean' },
});
function importScanTool(root, config) {
    return {
        name: 'memory_import_scan',
        description: '扫描本机所有已知记忆目录（DSH 原生格式、Qoder、Qoder-CN、Claude、WorkBuddy），'
            + '列出每个源的主题、条目数、是否可导入及不可导入原因，并标出被 .import-ignore.json 排除的源。'
            + '只读，不写入任何内容。',
        parameters: schema({}),
        output: {
            schema: schema({
                total: { type: 'number' }, importable: { type: 'number' }, ignored: { type: 'number' },
                ignoreFile: { type: 'string' },
                sources: { type: 'array', items: importSourceSchema },
            }),
            render: (_args, value) => text(value),
        },
        async execute() {
            const sources = await scanImportSources({ config, selfRoot: root });
            const ignore = await readImportIgnore(root);
            const marked = sources.map(source => (isIgnoredSource(source.id, ignore) ? { ...source, ignored: true } : source));
            return {
                total: marked.length,
                importable: marked.filter(source => source.importable).length,
                ignored: marked.filter(source => source.ignored === true).length,
                ignoreFile: hasAnyRule(ignore) ? IMPORT_IGNORE_FILE : '',
                sources: marked,
            };
        },
    };
}
function importApplyTool(root, config) {
    return {
        name: 'memory_import_apply',
        description: '把选中的外部记忆源写入当前记忆库。不传 ids 则导入全部可导入源；'
            + '用户主动导入绕过每小时/单批条数限制，检索到即写入（不消费模型频控预算）。'
            + '写入仍走准入路径（去重、敏感扫描、事务、锁），重复内容记为 duplicate 不重复写。'
            + '同主题已存在时一律跳过并计入 conflicted，绝不覆盖已有记忆的值、理由、标签、置信度与置顶。'
            + 'extra_roots 只允许传入 profile 里 allowed_import_roots 白名单内的目录。',
        parameters: schema({
            ids: { type: 'array', items: { type: 'string' }, description: '要导入的源 id；省略=全部可导入源' },
            dry_run: { type: 'boolean', description: '只统计将导入多少条，不写入' },
            extra_roots: { type: 'array', items: { type: 'string' }, description: '额外扫描的目录（绝对路径）；必须在 allowed_import_roots 之内，未配置时传了会报错' },
        }),
        output: {
            schema: schema({
                scanned: { type: 'number' }, selected: { type: 'number' }, candidates: { type: 'number' },
                imported: { type: 'number' }, duplicate: { type: 'number' }, deferred: { type: 'number' },
                rejected: { type: 'number' },
                conflicted: { type: 'number' },
                skipped: { type: 'number' }, ignoredSources: { type: 'number' },
                ignoredCandidates: { type: 'number' },
                dryRun: { type: 'boolean' }, quotaBypassed: { type: 'boolean' },
                failed: { type: 'array', items: schema({ id: { type: 'string' }, reason: { type: 'string' } }) },
            }),
            render: (_args, value) => text(value),
        },
        async execute(args) {
            const input = args;
            const ids = Array.isArray(input.ids)
                ? input.ids.filter((id) => typeof id === 'string')
                : undefined;
            const extraRoots = Array.isArray(input.extra_roots)
                ? input.extra_roots.filter((path) => typeof path === 'string')
                : undefined;
            // 白名单校验必须抛错：模型看到「导入 0 条」只会以为没内容，
            // 不会知道这是策略禁止读取该目录。
            assertAllowedExtraRoots(extraRoots ?? [], config);
            return applyImportSources({
                root,
                config,
                dryRun: input.dry_run === true,
                ...(ids === undefined ? {} : { ids }),
                ...(extraRoots === undefined ? {} : { extraRoots }),
            });
        },
    };
}
function relocateTool(root, config) {
    return {
        name: 'memory_relocate',
        description: '把当前记忆库迁移到新位置：目标必须位于 allowed_relocate_roots 白名单，'
            + '**未配置白名单时一律拒绝**。持锁复制全部文件（跳过运行期锁）、回读逐文件核对内容哈希，'
            + '原目录保留作为备份。迁移后需把 memory_root 改成新路径并重启 DSH 才生效。',
        parameters: schema({
            target: { type: 'string', description: '新位置的绝对路径（支持 ~ 开头）；必须在 allowed_relocate_roots 之内' },
            dry_run: { type: 'boolean', description: '只校验目标是否可用，不复制任何文件' },
            allow_unsafe_target: { type: 'boolean', description: '仅当用户明确同意迁移到同步盘/映射网络盘目录时传 true；仍必须位于 allowed_relocate_roots 白名单内' },
        }, ['target']),
        output: {
            schema: schema({
                ok: { type: 'boolean' }, target: { type: 'string' }, dryRun: { type: 'boolean' },
                copiedFiles: { type: 'number' }, copiedBytes: { type: 'number' },
                rowsBefore: { type: 'number' }, rowsAfter: { type: 'number' },
                warnings: { type: 'array', items: { type: 'string' } },
                problems: { type: 'array', items: { type: 'string' } },
                nextSteps: { type: 'array', items: { type: 'string' } },
            }),
            render: (_args, value) => text(value),
        },
        async execute(args) {
            const input = args;
            if (typeof input.target !== 'string' || input.target.trim() === '') {
                throw new TypeError('target 必须是非空字符串');
            }
            // 白名单校验必须抛错而不是返回 ok:false：模型看到「迁移未完成」会换个目录再试，
            // 只有明确报错它才会知道这是策略禁止而不是偶发失败。
            assertAllowedRelocateTarget(input.target, config);
            return relocateMemory({
                root,
                target: input.target,
                dryRun: input.dry_run === true,
                allowUnsafeTarget: input.allow_unsafe_target === true,
                config,
            });
        },
    };
}
function backupTool(root, config) {
    return {
        name: 'memory_backup',
        description: '在归档锁内创建一份一致性快照（INDEX、正文、pending、cursor、配额账本与事务日志），'
            + '返回备份目录名，供 memory_restore 使用。',
        parameters: schema({
            label: { type: 'string', description: '可选备份目录名；省略时按时间生成' },
        }),
        output: {
            schema: schema({
                ok: { type: 'boolean' }, label: { type: 'string' }, dir: { type: 'string' },
                files: { type: 'number' },
            }),
            render: (_args, value) => text(value),
        },
        async execute(args) {
            const input = args;
            const now = new Date().toISOString();
            const label = typeof input.label === 'string' && input.label.trim() !== ''
                ? input.label.trim()
                : undefined;
            if (label !== undefined)
                validatePathSegment(label);
            const result = await createBackup(root, {
                now, runId: `backup-${Date.parse(now).toString(36)}`,
                ...(label === undefined ? {} : { label }),
            }, config);
            return {
                ok: true,
                label: label ?? backupLabel(now),
                dir: result.dir,
                files: Object.keys(result.manifest.files).length,
            };
        },
    };
}
function restoreTool(root, config) {
    return {
        name: 'memory_restore',
        description: '从 <memory_root>/backups/<label> 恢复一份备份。恢复前逐文件校验哈希，'
            + '任一文件不符则整体拒绝；恢复期间持锁，并清掉旧命中分片与遗留事务日志。'
            + '这是覆盖整个记忆库的破坏性操作：必须先由用户本人确认（见 confirm 参数），'
            + '模型不能自行决定恢复。恢复会自动留一份回滚快照，写盘失败时按它回滚。',
        parameters: schema({
            label: { type: 'string', description: 'memory_backup 返回的备份目录名' },
            dry_run: { type: 'boolean', description: '只校验备份文件哈希，不写盘' },
            confirm: { type: 'boolean', description: '用户已明确同意覆盖当前记忆库时才传 true；否则本工具只做校验' },
        }, ['label']),
        output: {
            schema: schema({
                ok: { type: 'boolean' }, label: { type: 'string' }, files: { type: 'number' },
                dryRun: { type: 'boolean' }, createdAt: { type: 'string' },
                needsConfirmation: { type: 'boolean' }, rollbackDir: { type: 'string' },
            }),
            render: (_args, value) => text(value),
        },
        async execute(args) {
            const input = args;
            if (typeof input.label !== 'string' || input.label.trim() === '')
                throw new TypeError('label 必须是非空字符串');
            const label = input.label.trim();
            const backupDir = resolveBackupDir(root, label);
            if (input.dry_run === true || input.confirm !== true) {
                // 预览与真正恢复共用只读校验：哈希、大小上限与路径包含性任一不符都必须失败。
                const manifest = await verifyBackup(backupDir);
                return {
                    ok: true, label, files: Object.keys(manifest.files).length,
                    dryRun: true, createdAt: manifest.createdAt,
                    // 未确认时明确告诉模型：需要用户拍板，不能自己再调一次带 confirm。
                    needsConfirmation: input.confirm !== true,
                    rollbackDir: '',
                };
            }
            const now = new Date().toISOString();
            const result = await restoreBackup(root, backupDir, {
                now, runId: `restore-${Date.parse(now).toString(36)}`, config,
            });
            return {
                ok: true, label, files: result.restored.length,
                dryRun: false, createdAt: result.manifest.createdAt,
                needsConfirmation: false, rollbackDir: result.rollbackDir,
            };
        },
    };
}
function rememberToolDefinition(root, config) {
    return {
        name: 'memory_remember',
        description: '把值得长期记住的事实写入记忆库。优先记两类：①用户习惯——偏好、工作方式、'
            + '决策习惯、命名与审批习惯；②对话约定——双方认可的回复格式、节奏、称呼与禁忌。'
            + '自动分类为新增/更新/重复；受每小时新增配额约束，超出配额会进入 pending 并在下次归档重试；'
            + '待重试队列已满（默认 500 条）时拒绝新候选并返回 kind=rejected，旧队列原样保留。',
        parameters: schema({
            key: { type: 'string', description: '记忆主题，例如「发布方式」' },
            value: { type: 'string', description: '事实正文' },
            reason: { type: 'string', description: '理由或来源，可空' },
            tags: { type: 'array', items: { type: 'string' }, description: '3 到 6 个标签' },
            confidence: { type: 'string', enum: ['高', '中', '低'] },
            pin: { type: 'boolean', description: '置顶后不参与移冷' },
        }, ['key', 'value', 'tags']),
        output: {
            schema: schema({ kind: { type: 'string' }, id: { type: 'string' }, reason: { type: 'string' } }),
            render: (_args, value) => text(value),
        },
        async execute(args) {
            const input = args;
            const candidate = parseCandidates({
                candidates: [{
                        key: input.key,
                        value: input.value,
                        reason: typeof input.reason === 'string' ? input.reason : '',
                        tags: input.tags,
                        confidence: typeof input.confidence === 'string' ? input.confidence : '中',
                        pin: input.pin === true,
                        event_at: null,
                    }],
            })[0];
            if (candidate === undefined)
                throw new TypeError('候选未通过校验');
            const outcome = await rememberCandidate(root, candidate, {
                now: new Date().toISOString(),
                runId: `remember-${Date.now().toString(36)}`,
                config,
            });
            return {
                kind: outcome.kind, id: outcome.id ?? '',
                ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
            };
        },
    };
}
