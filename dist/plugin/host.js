/**
 * Host half of the dsh-memory bundle.
 *
 * 面板请求时读取 `<memory_root>/INDEX.md` 并返回统计；模型侧注册工具。
 * 启动时做崩溃恢复并调度小时归档；默认每天自动收拢一次本机其他工具的记忆
 * （可用 `auto_import: false` 关闭）。
 *
 * 0.7.2 修复：配置真正传给工具/自动导入；接入事务恢复、小时归档调度、
 * 备份/恢复与命中采集；调度器随宿主生命周期卸载。
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { existsSync, openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolvePluginConfig, DEFAULT_CONFIG, CAPACITY_TIERS } from "../config.js";
import { assertRootWritable, checkMemoryRoot, isWithin, registerRootPolicy } from "../storage/paths.js";
import { isReclaimConflictError, reclaimSpace } from "../storage/reclaim.js";
import { writeFileAtomic } from "../storage/atomic.js";
import { withArchiveLock } from "../storage/lock.js";
import { recoverTransactions } from "../storage/transaction.js";
import { readIndexStatus } from "../storage/status.js";
import { readEntry } from "../storage/repository.js";
import { createLogger } from "../log.js";
import { getTelemetry } from "../core/telemetry.js";
import { bridgePluginLogger, logRuntimeEvent, readPluginVersion } from "../core/runtime-log.js";
import { autoExtractRunId, createAutoExtractor } from "../adapters/auto-extract.js";
import { inboxEntryDigest, readInbox, updateInboxStatus } from "../storage/inbox.js";
import { rememberCandidate } from "../storage/remember.js";
import { relocateMemory } from "../storage/relocate.js";
import { toRememberCandidate } from "../core/extract-rules.js";
import { autoImportOnFirstRun } from "./auto-import.js";
import { consolidateOnFirstRun } from "../storage/consolidate-run.js";
import { startArchiveLifecycle } from "./scheduler.js";
import { createMemoryTools } from "./tools.js";
export const STATUS_PATH = '/plugins/dsh-memory/status';
export const CONFIG_PATH = '/plugins/dsh-memory/config';
export const RECLAIM_PATH = '/plugins/dsh-memory/reclaim';
export const TELEMETRY_PATH = '/plugins/dsh-memory/telemetry';
export const ENTRY_PATH = '/plugins/dsh-memory/entry';
export const inject = ['webServer'];
export function resolveMemoryRoot(configured, env = process.env) {
    const trimmed = configured?.trim() || (env['DSH_MEMORY_ROOT'] ?? '').trim();
    if (trimmed === '')
        return join(homedir(), '.dsh', 'memory');
    const expanded = trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(homedir(), trimmed.slice(1))
        : trimmed;
    return resolve(expanded);
}
/** `.ui.json` 的默认值与键名：读写都以它为基线，避免投影时把未知字段抹掉。 */
const UI_DEFAULTS = { nebula: true, nebulaOpacity: 0.46, theme: 'paper' };
/** 从磁盘读到的原始对象（含未知字段）；读不到或坏 JSON 返回 null。 */
async function readUiRaw(root) {
    try {
        const parsed = JSON.parse(await readFile(join(root, '.ui.json'), 'utf8'));
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : null;
    }
    catch {
        return null;
    }
}
/** 外观配置单独存一份，读写都不经过插件重载，面板改完立即生效。 */
async function readUiSettings(root) {
    const parsed = await readUiRaw(root);
    if (parsed === null)
        return null;
    // 已知键给出规范化后的值，未知键原样保留：面板只认识三样，别把它不认识的项吃掉。
    return {
        ...parsed,
        nebula: parsed.nebula !== false,
        nebulaOpacity: typeof parsed.nebulaOpacity === 'number' ? parsed.nebulaOpacity : UI_DEFAULTS.nebulaOpacity,
        // 主题：四套设计系统之一；未知值由前端回落到 paper
        theme: typeof parsed.theme === 'string' && parsed.theme !== '' ? parsed.theme : UI_DEFAULTS.theme,
    };
}
async function writeUiSettings(root, patch) {
    // 先合并到磁盘上的完整对象再写：整份覆盖会丢掉本模块不认识的字段。
    const current = (await readUiRaw(root)) ?? { ...UI_DEFAULTS };
    const next = {
        ...current,
        nebula: Object.prototype.hasOwnProperty.call(patch, 'nebula_bg') ? patch.nebula_bg !== false : (typeof current.nebula === 'boolean' ? current.nebula : UI_DEFAULTS.nebula),
        nebulaOpacity: Object.prototype.hasOwnProperty.call(patch, 'nebula_opacity') && typeof patch.nebula_opacity === 'number' ? patch.nebula_opacity : (typeof current.nebulaOpacity === 'number' ? current.nebulaOpacity : UI_DEFAULTS.nebulaOpacity),
        theme: Object.prototype.hasOwnProperty.call(patch, 'theme') && THEME_IDS.includes(patch.theme) ? patch.theme : (typeof current.theme === 'string' && current.theme !== '' ? current.theme : UI_DEFAULTS.theme),
    };
    await writeFileAtomic(join(root, '.ui.json'), JSON.stringify(next));
    return next;
}
async function readUiSnapshot(root) {
    return readFileSnapshot(join(root, '.ui.json'));
}
async function readFileSnapshot(path) {
    try {
        return { existed: true, raw: await readFile(path, 'utf8') };
    }
    catch {
        return { existed: false, raw: '' };
    }
}
/** 回滚单个文件到请求前状态；失败会抛出，由调用方汇总成「回滚不完整」提示（M3）。 */
async function restoreFileSnapshot(path, snapshot) {
    if (snapshot.existed)
        await writeFileAtomic(path, snapshot.raw);
    else
        await rm(path, { force: true });
}
/** 行为配置存独立文件：profile patch 里的覆盖行压不过 bundle 的 insert 行，只能自己管。 */
/** 可选主题白名单；与前端 THEMES 的 id 一一对应。 */
const THEME_IDS = ['paper', 'linear', 'vercel', 'raycast', 'sentry'];
/** 请求体大小上限：面板只提交很小的 JSON（配置补丁、inbox 裁决），超出直接断。 */
const MAX_BODY_BYTES = 64 * 1024;
/** readJsonBody 的「超限」哨兵，与「解析失败」区分开，调用方据此回 413。 */
const BODY_TOO_LARGE = Symbol('body too large');
/** 同步版原子写：同目录临时文件 + fsync + rename，避免 .settings.json 被写坏。 */
function writeFileAtomicSync(target, content) {
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
        const fd = openSync(temp, 'wx');
        try {
            writeSync(fd, content, 0, 'utf8');
            fsyncSync(fd);
        }
        finally {
            closeSync(fd);
        }
        renameSync(temp, target);
    }
    catch (error) {
        try {
            unlinkSync(temp);
        }
        catch { /* 临时文件删不掉不影响结果 */ }
        throw error;
    }
}
function readStoredSettings(root) {
    try {
        const parsed = JSON.parse(readFileSync(join(root, '.settings.json'), 'utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const record = parsed;
        const out = {};
        for (const key of BEHAVIOUR_KEYS) {
            if (Object.prototype.hasOwnProperty.call(record, key))
                out[key] = record[key];
        }
        return out;
    }
    catch {
        return {};
    }
}
function writeStoredSettings(root, patch) {
    const current = readStoredSettings(root);
    const next = { ...current };
    for (const key of BEHAVIOUR_KEYS) {
        if (Object.prototype.hasOwnProperty.call(patch, key))
            next[key] = patch[key];
    }
    // 原子写：写一半崩掉会让 .settings.json 变成非法 JSON，
    // 读回来是 {}，于是 memory_root 退回默认目录、用户关掉的开关全部重新打开。
    writeFileAtomicSync(join(root, '.settings.json'), JSON.stringify(next));
    return next;
}
/** 读取 JSON 请求体；失败返回 null，不抛错。超限返回 BODY_TOO_LARGE。 */
async function readJsonBody(req) {
    let raw = '';
    let bytes = 0;
    try {
        for await (const chunk of req) {
            bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk, 'utf8') : chunk.length;
            if (bytes > MAX_BODY_BYTES) {
                // 立刻停止读：不然调用方可以一直往这连接里灌，内存无上限增长。
                if (typeof req.destroy === 'function')
                    req.destroy();
                return BODY_TOO_LARGE;
            }
            raw += chunk;
        }
    }
    catch {
        return null;
    }
    try {
        const parsed = JSON.parse(raw || '{}');
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : null;
    }
    catch {
        return null;
    }
}
/** 对外只回错误类别，完整信息写 .debug.log：绝对路径不该出现在响应体里。 */
function errorCategory(error, fallback) {
    const value = error === null || error === undefined ? undefined : error.code;
    const code = typeof value === 'string' && value !== '' ? value : '未知错误';
    return `${fallback}（${code}）`;
}
function errorMessage(error) {
    const detail = error === null || error === undefined ? undefined : error.message;
    return typeof detail === 'string' && detail !== '' ? detail : String(error);
}
/**
 * 启动时恢复未完成事务：持归档锁执行，避免与启动后的工具/自动导入/归档写入交叠。
 * 失败只记录日志不抛出（恢复尽力而为，不拖垮插件启动）；返回的 Promise 用于写入门闩。
 */
async function recoverStartupTransactions(root, config, log) {
    const now = new Date().toISOString();
    const lockDir = join(root, '.lock');
    try {
        assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
        const report = await withArchiveLock(lockDir, {
            runId: `startup-recovery-${process.pid}-${Date.now().toString(36)}`,
            pid: process.pid, acquiredAt: now, heartbeatAt: now,
        }, {
            now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
        }, async () => recoverTransactions(root));
        log.info('启动事务恢复完成', {
            recovered: report.recovered.length, completed: report.completed.length, reconciled: report.reconciled.length,
        });
    }
    catch (error) {
        log.error('事务恢复失败', { message: errorMessage(error) });
    }
}
/**
 * 同源校验。
 *
 * 面板的四个 POST 路由（inbox / config / pick-folder / extract）能改配置、迁移记忆库、
 * 触发模型调用。实测宿主不做任何 Origin/Host 校验，本机任意网页都能打进来。
 *
 * 1.8.0 之前的规则是「有 Origin 且与 Host 一致就放行」。这条被 DNS rebinding 绕过：
 * 攻击页在 evil.com，把它解析到 127.0.0.1，浏览器发的请求带 `Host: evil.com:端口` 与
 * `Origin: http://evil.com`——两者天然一致，于是本机服务被当成 evil.com 自己人。
 * 现在只认回环字面量：Host 必须是 127.0.0.1 / localhost / [::1]（可带端口），
 * Origin 也必须回环（端口不限，Electron 里常见不同端口的本地页面）。
 * DSH GUI 的面板是 http://127.0.0.1:62918 同源请求，照常放行。
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
/** 取出主机名（去掉端口），IPv6 方括号形式保留括号。 */
function hostNameOf(value) {
    const host = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const bracketed = /^(\[[^\]]+\])(?::\d+)?$/.exec(host);
    if (bracketed !== null)
        return bracketed[1];
    return host.replace(/:\d+$/, '');
}
/** 从普通 headers 对象或 Fetch Headers 中取一个头；缺失或非字符串一律按空串。 */
function headerValue(headers, name) {
    if (headers === null || typeof headers !== 'object')
        return '';
    const getter = headers.get;
    if (typeof getter === 'function') {
        let value;
        try {
            value = getter.call(headers, name);
        }
        catch {
            return '';
        }
        return typeof value === 'string' ? value : '';
    }
    const value = headers[name];
    if (typeof value === 'string')
        return value;
    if (Array.isArray(value) && typeof value[0] === 'string')
        return value[0];
    return '';
}
function isSameOrigin(req) {
    const headers = req !== null && typeof req === 'object' ? req.headers : undefined;
    const host = headerValue(headers, 'host');
    const origin = headerValue(headers, 'origin');
    // 缺失 Host 的位置调用（Node 自己的 fetch 替身、测试）沿用既有容忍。
    if (host !== '' && !LOOPBACK_HOSTS.has(hostNameOf(host)))
        return false;
    if (origin === '')
        return true; // 无 Origin：非浏览器调用，Host 已确认回环
    let originUrl;
    try {
        originUrl = new URL(origin);
    }
    catch {
        return false; // Origin: null（沙箱 iframe / 本地文件）等
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:')
        return false;
    return LOOPBACK_HOSTS.has(originUrl.hostname.toLowerCase());
}
function refuseCrossOrigin(req, res) {
    if (isSameOrigin(req))
        return false;
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, problem: '拒绝跨源请求' }));
    return true;
}
/**
 * 面板可写的行为配置项及其类型。
 * 之前只按 key 名放行，值完全不校验：`memory_root: 123` 会在重启后让 apply() 抛错、
 * 插件整体失活；`extract_idle_minutes: "abc"` 会让空闲门槛变成 NaN，
 * 于是每 60 秒扫一次就对每个会话调一次模型。
 */
const BEHAVIOUR_SCHEMA = {
    auto_archive: 'boolean',
    auto_import: 'boolean',
    auto_recall: 'boolean',
    auto_extract: 'boolean',
    auto_confirm: 'boolean',
    allow_unsafe_root: 'boolean',
    extract_idle_minutes: 'int',
    extract_min_messages: 'int',
    memory_max_entries: 'int',
    auto_consolidate: 'boolean',
    consolidate_threshold: 'number',
    memory_root: 'string',
};
/**
 * 可持久化的行为配置键：由 schema 派生，不再手写第二份清单。
 *
 * 之前这两份清单各写一份，schema 加了 memory_max_entries / auto_consolidate /
 * consolidate_threshold 而这里没加：校验接受、`hasBehaviour` 为真、写入时按
 * BEHAVIOUR_KEYS 遍历把它们静默丢弃，接口仍回 { ok: true, restart: true }，
 * 重启后一律还原——面板上的「自动整合」是个假开关，手写 .settings.json 也救不回来。
 */
const BEHAVIOUR_KEYS = Object.keys(BEHAVIOUR_SCHEMA);
/** 校验面板提交的行为配置；返回 { value, problem }。 */
function validateBehaviour(patch) {
    const out = {};
    for (const [key, value] of Object.entries(patch)) {
        const kind = BEHAVIOUR_SCHEMA[key];
        if (kind === undefined) {
            return { value: null, problem: `不允许的配置项：${key}` };
        }
        if (kind === 'boolean') {
            if (typeof value !== 'boolean')
                return { value: null, problem: `${key} 必须是布尔值` };
        }
        else if (kind === 'int') {
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 10_000)
                return { value: null, problem: `${key} 必须是 1 到 10000 的整数` };
        }
        else if (kind === 'number') {
            // 整合阈值是 0–1 的相似度分数；超出范围要么永不合并、要么合并一切。
            if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1)
                return { value: null, problem: `${key} 必须是 0 到 1 之间的数值` };
        }
        else if (typeof value !== 'string') {
            return { value: null, problem: `${key} 必须是字符串` };
        }
        else if (key === 'memory_root') {
            const checked = validateMemoryRootValue(value);
            if (!checked.ok)
                return { value: null, problem: checked.problem };
            out[key] = checked.value;
            continue;
        }
        out[key] = value;
    }
    return { value: out, problem: null };
}
/**
 * `memory_root` 保存前的语义校验（M3）：
 * 空串不能悄悄回退默认根、相对路径不能按进程 cwd 解析、控制字符/Windows 非法文件名字符直接拒绝。
 * 允许 `~` / `~/...` 写法（在 apply 时展开成绝对路径），其余必须是绝对路径。
 */
function validateMemoryRootValue(raw) {
    const text = raw.trim();
    if (text === '')
        return { ok: false, problem: 'memory_root 不能为空' };
    if (/[\u0000-\u001f<>"|?*]/.test(text))
        return { ok: false, problem: 'memory_root 含非法字符' };
    const expanded = text === '~' || text.startsWith('~/') || text.startsWith('~\\')
        ? join(homedir(), text.slice(1))
        : text;
    if (!isAbsolute(expanded))
        return { ok: false, problem: 'memory_root 必须是绝对路径（不支持相对路径）' };
    return { ok: true, value: text };
}
export function apply(ctx, config = {}) {
    // 行为配置以 .settings.json 为准：profile patch 的覆盖行对 bundle 行无效。
    const earlyRoot = resolveMemoryRoot(config.memory_root);
    const stored = readStoredSettings(earlyRoot);
    // 手改过的 .settings.json 也必须过类型校验：坏值不能让插件失活，
    // 也不能让提取门槛变成 NaN（那样每 60 秒扫一次就对每个会话调一次模型）。
    const sanitized = {};
    for (const [key, value] of Object.entries(stored)) {
        const kind = BEHAVIOUR_SCHEMA[key];
        if (kind === 'boolean' && typeof value === 'boolean')
            sanitized[key] = value;
        else if (kind === 'int' && typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 10_000)
            sanitized[key] = value;
        else if (kind === 'number' && typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1)
            sanitized[key] = value;
        else if (kind === 'string' && typeof value === 'string') {
            // 旧库/手改的非法 memory_root 不能把根目录带到相对路径或空值上：丢弃并走默认根/配置值。
            if (key === 'memory_root') {
                const checked = validateMemoryRootValue(value);
                if (checked.ok)
                    sanitized[key] = checked.value;
            }
            else {
                sanitized[key] = value;
            }
        }
    }
    const effective = { ...config, ...sanitized };
    // profile patch 里混有插件级开关，先投影再校验，否则 resolveConfig 会拒绝未知键。
    const resolved = resolvePluginConfig(effective);
    const root = resolveMemoryRoot(effective.memory_root);
    // 没有显式配置对象的辅助写入口（inbox 等）共用同一份根策略；启动时按当前配置登记。
    registerRootPolicy(root, effective.allow_unsafe_root === true);
    // 旧 .debug.log 句柄保持兼容；同时把 info/warn/error 桥接到受管 .runtime 结构化运行日志。
    const log = bridgePluginLogger(root, createLogger(earlyRoot));
    void logRuntimeEvent(root, {
        level: 'info',
        category: 'lifecycle',
        event: 'plugin.start',
        message: 'dsh-memory 插件启动',
        data: {
            version: readPluginVersion(),
            autoArchive: effective.auto_archive !== false,
            autoImport: effective.auto_import !== false,
            autoRecall: effective.auto_recall === true,
            autoExtract: effective.auto_extract !== false,
            autoConsolidate: effective.auto_consolidate !== false,
        },
    });
    log.info('apply', {
        root,
        mergedFromFile: Object.keys(sanitized),
        droppedFromFile: Object.keys(stored).filter(key => !Object.hasOwn(sanitized, key)),
        auto_archive: effective.auto_archive !== false,
        auto_import: effective.auto_import !== false,
        auto_recall: effective.auto_recall === true,
        allow_unsafe_root: effective.allow_unsafe_root === true,
        auto_consolidate: effective.auto_consolidate !== false,
    });
    // 启动恢复完成前关闭写入门闩：工具、inbox 写入、自动导入/整合、迁移与回收都等它。
    let startupGate = Promise.resolve();
    /** 启动每日任务（自动导入 → 自动整合）的完成栅栏；配置写入/迁移与回收先等它结束，避免并发改库。 */
    let dailyTasksGate = Promise.resolve();
    // 插件卸载（ctx.effect 清理）后后台维护任务不得再启动/写盘，避免和宿主清理根目录竞态。
    let disposed = false;
    ctx.effect(() => () => {
        disposed = true;
        void logRuntimeEvent(root, {
            level: 'info',
            category: 'lifecycle',
            event: 'plugin.stop',
            message: 'dsh-memory 插件停止',
            data: { version: readPluginVersion() },
        });
    });
    const afterStartupTick = () => startupGate.then(() => new Promise(resolve => {
        const timer = setTimeout(resolve, 0);
        timer.unref?.();
    }));
    // 面板可调项：随状态一起返回，客户端据此决定底图与透明度
    const ui = {
        nebula: config.nebula_bg !== false,
        nebulaOpacity: typeof config.nebula_opacity === 'number' ? config.nebula_opacity : 0.46,
    };
    const check = checkMemoryRoot(root, { allowUnsafe: effective.allow_unsafe_root === true });
    ctx.effect(() => ctx.webServer.register({
        path: STATUS_PATH,
        resource: async (request) => {
            // 只读状态同样暴露 root/indexPath/entries/inbox：与写路由共用同源规则，
            // 外部 Origin 或非回环 Host（DNS rebinding）一律 403。
            if (!isSameOrigin(request)) {
                return Response.json({ ok: false, problem: '拒绝跨源请求' }, { status: 403 });
            }
            await startupGate;
            // 每次请求都读一次外观配置：面板改完不必重启就能看到变化
            const liveUi = (await readUiSettings(root)) ?? ui;
            // 根目录只是「有风险」（网络盘/同步盘且未开 allow_unsafe_root）时仍然照实读：
            // 以前这里直接回 refusedStatus，面板显示空库，而 memory_remember 等写入口
            // 照常往同一个目录写——用户看到的是「没有记忆」，实际记忆一直在增加。
            // 风险要靠 warnings 明确告知，不能靠假装库是空的。
            const status = await readIndexStatus(root);
            const inboxPending = (await readInbox(root).catch(() => [])).filter(entry => entry.status === 'pending');
            const rootWarnings = [...check.warnings, ...(check.ok ? [] : check.problems)];
            return Response.json({
                ...status,
                ...(status.ok || check.ok ? {} : { problem: status.problem ?? check.problems.join('；') }),
                ui: liveUi,
                inbox: inboxPending,
                // 容量上限随状态返回，面板据此显示「N / 1800」的占用比；
                // tiers 是面板上容量选择器的可选项（与 CAPACITY_TIERS 同一份）。
                capacity: {
                    maxEntries: resolved.memory_max_entries,
                    tiers: CAPACITY_TIERS,
                },
                ...(rootWarnings.length === 0 ? {} : { warnings: rootWarnings }),
            });
        },
    }));
    // 调用追踪里点开的单条记忆：只读、同源、GET only，按精确 id 从 INDEX + 正文读取完整内容。
    // 与 /status 的批量精简视图分开：完整正文只在用户主动点开某一条时才返回，且不写入任何日志。
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: ENTRY_PATH,
        resource: async (request) => {
            const noStore = { 'cache-control': 'no-store' };
            if (!isSameOrigin(request)) {
                return Response.json({ ok: false, problem: '拒绝跨源请求' }, { status: 403, headers: noStore });
            }
            if (request?.method !== 'GET') {
                return Response.json({ ok: false, problem: '只支持 GET' }, { status: 405, headers: { ...noStore, allow: 'GET' } });
            }
            let id = '';
            try {
                const ids = new URL(typeof request.url === 'string' ? request.url : ENTRY_PATH, 'http://127.0.0.1').searchParams.getAll('id');
                if (ids.length === 1)
                    id = (ids[0] ?? '').trim();
            }
            catch {
                return Response.json({ ok: false, problem: '请求地址无效' }, { status: 400, headers: noStore });
            }
            if (id === '' || !/^[A-Za-z0-9._-]{1,64}$/.test(id) || id === '.' || id.includes('..')) {
                return Response.json({ ok: false, problem: '记忆编号无效' }, { status: 400, headers: noStore });
            }
            await startupGate;
            try {
                const entry = await readEntry(root, id);
                if (entry === null) {
                    return Response.json({ ok: false, problem: '记忆不存在或已被移除' }, { status: 404, headers: noStore });
                }
                return Response.json({
                    ok: true,
                    entry: {
                        id: entry.id,
                        topic: entry.key,
                        summary: entry.summary,
                        value: entry.value,
                        reason: entry.reason,
                        tags: entry.tags,
                        eventAt: entry.eventAt ?? '',
                        observedAt: entry.observedAt,
                        updatedAt: entry.updatedAt,
                    },
                }, { headers: noStore });
            }
            catch {
                log.warn('读取记忆详情失败', { id });
                return Response.json({ ok: false, problem: '读取记忆失败' }, { status: 500, headers: noStore });
            }
        },
    }));
    // 调用追踪只读路由：GET only / 同源校验 / 参数校验 / 脱敏聚合；不回任何记忆正文或密钥。
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: TELEMETRY_PATH,
        handler: async (req, res) => {
            const send = (code, payload, extraHeaders = {}) => {
                res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
                res.end(JSON.stringify(payload));
            };
            if (req.method !== 'GET') {
                send(405, { ok: false, problem: '只支持 GET' }, { allow: 'GET' });
                return;
            }
            if (refuseCrossOrigin(req, res))
                return;
            try {
                await startupGate;
                let url;
                try {
                    url = new URL(typeof req.url === 'string' ? req.url : TELEMETRY_PATH, 'http://127.0.0.1');
                }
                catch {
                    throw new RangeError('请求地址无效');
                }
                const readInt = (name, fallback, min, max) => {
                    const values = url.searchParams.getAll(name);
                    if (values.length === 0)
                        return fallback;
                    if (values.length > 1)
                        throw new RangeError(`${name} 不能重复`);
                    const raw = (values[0] ?? '').trim();
                    if (!/^\d+$/.test(raw))
                        throw new RangeError(`${name} 必须是 ${min} 到 ${max} 的整数`);
                    const numeric = Number(raw);
                    if (!Number.isSafeInteger(numeric) || numeric < min || numeric > max)
                        throw new RangeError(`${name} 必须是 ${min} 到 ${max} 的整数`);
                    return numeric;
                };
                const days = readInt('days', 30, 1, 30);
                const limit = readInt('limit', 30, 1, 100);
                const beforeValues = url.searchParams.getAll('before');
                if (beforeValues.length > 1)
                    throw new RangeError('before 不能重复');
                const rawBefore = beforeValues.length === 1 ? (beforeValues[0] ?? '').trim() : '';
                const result = await getTelemetry({
                    root, days, limit,
                    ...(rawBefore === '' ? {} : { before: rawBefore }),
                });
                if (!result.ok) {
                    send(500, { ok: false, problem: result.problem ?? '遥测数据读取失败' });
                    return;
                }
                send(200, result);
            }
            catch (error) {
                if (error instanceof RangeError || error instanceof TypeError) {
                    send(400, { ok: false, problem: error instanceof Error ? error.message : '查询参数无效' });
                    return;
                }
                log.warn('遥测读取失败', { message: errorMessage(error) });
                send(500, { ok: false, problem: '遥测读取失败' });
            }
        },
    }), 'dsh-memory telemetry');
    // 面板内的设置界面读写这里。resource 路由只接 GET/HEAD，POST 必须用 handler 自己接管响应。
    // inbox：待确认候选的读取与裁决
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-memory/inbox',
        handler: async (req, res) => {
            const send = (code, payload) => {
                res.writeHead(code, { 'content-type': 'application/json' });
                res.end(JSON.stringify(payload));
            };
            if (refuseCrossOrigin(req, res))
                return;
            if (req.method === 'GET' || req.method === 'HEAD') {
                await startupGate;
                const entries = await readInbox(root).catch(() => []);
                send(200, { ok: true, entries: entries.filter(entry => entry.status === 'pending') });
                return;
            }
            if (req.method !== 'POST') {
                send(405, { ok: false });
                return;
            }
            await startupGate;
            const body = await readJsonBody(req);
            if (body === BODY_TOO_LARGE) {
                send(413, { ok: false, problem: `请求体超过 ${MAX_BODY_BYTES} 字节上限` });
                return;
            }
            const id = body && typeof body.id === 'string' ? body.id : '';
            const action = body && typeof body.action === 'string' ? body.action : '';
            if (!id || (action !== 'accept' && action !== 'reject')) {
                send(400, { ok: false, problem: '需要 id 与 action(accept|reject)' });
                return;
            }
            const entries = await readInbox(root).catch(() => []);
            const target = entries.find(entry => entry.id === id && entry.status === 'pending');
            if (!target) {
                send(404, { ok: false, problem: '候选不存在或已处理' });
                return;
            }
            if (action === 'reject') {
                const rejected = await updateInboxStatus(root, id, 'rejected');
                if (rejected === null) {
                    send(409, {
                        ok: false, action: 'stale', status: 'pending',
                        problem: '待确认条目在你拒绝期间被新内容替换，新内容仍留在待确认箱，请重新审阅',
                    });
                    return;
                }
                send(200, { ok: true, action: 'rejected' });
                return;
            }
            try {
                const now = new Date().toISOString();
                const digest = inboxEntryDigest(target);
                // inbox 存的是面板字段（topic/summary），写入契约是 key/value；转换在规则层统一做。
                const result = await rememberCandidate(root, toRememberCandidate(target), {
                    config: resolved,
                    now,
                    runId: `inbox-${id}`,
                });
                if (result.kind === 'deferred' || result.kind === 'rejected') {
                    // 候选没有进正式库：待确认箱条目保持 pending，不能用 200 accepted 骗用户/面板。
                    send(409, {
                        ok: false,
                        action: result.kind,
                        status: 'pending',
                        problem: result.kind === 'deferred'
                            ? '当前配额或容量已满：候选已进入待重试队列并留在待确认箱，尚未写入正式库'
                            : '待重试队列已满：候选未入队也未写入正式库，仍留在待确认箱',
                        result,
                    });
                    return;
                }
                // 只有真正落库（或已存在完全相同的记忆）才标 accepted；
                // 用内容指纹做条件更新：写入期间同 topic 被替换（新 id/新摘要）时，不把未审阅的新内容一并标已接受。
                const updated = await updateInboxStatus(root, id, 'accepted', digest);
                if (updated === null) {
                    send(409, {
                        ok: false,
                        action: 'stale',
                        status: 'pending',
                        problem: '待确认条目在你确认期间被新内容替换：旧内容已写入，新内容仍留在待确认箱，请重新审阅',
                        result,
                    });
                    return;
                }
                send(200, { ok: true, action: 'accepted', result });
            }
            catch (error) {
                // 完整信息进 .debug.log：响应体里回绝对路径等于把本机目录结构发给任何本机网页。
                log.error('inbox 写入失败', { id, message: errorMessage(error) });
                send(500, { ok: false, problem: errorCategory(error, '写入失败') });
            }
        },
    }), 'dsh-memory inbox');
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: CONFIG_PATH,
        handler: async (req, res) => {
            const editor = (typeof ctx.get === 'function' ? ctx.get('configEditor') : undefined);
            const entry = ctx.fiber && ctx.fiber.entry ? ctx.fiber.entry : undefined;
            const send = (code, payload) => {
                res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(payload));
            };
            // 启动恢复完成前不读取/回报视图，也避免恢复日志还在落盘时根目录就被清理。
            await startupGate;
            const current = entry && entry.config ? entry.config : {};
            const storedNow = readStoredSettings(root);
            const liveUi = (await readUiSettings(root)) ?? null;
            const view = {
                auto_archive: Object.prototype.hasOwnProperty.call(storedNow, 'auto_archive') ? storedNow.auto_archive !== false : current.auto_archive !== false,
                auto_import: Object.prototype.hasOwnProperty.call(storedNow, 'auto_import') ? storedNow.auto_import !== false : current.auto_import !== false,
                auto_consolidate: Object.prototype.hasOwnProperty.call(storedNow, 'auto_consolidate') ? storedNow.auto_consolidate !== false : current.auto_consolidate !== false,
                consolidate_threshold: (() => {
                    const raw = Object.prototype.hasOwnProperty.call(storedNow, 'consolidate_threshold') ? storedNow.consolidate_threshold : current.consolidate_threshold;
                    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw < 1 ? raw : 0.58;
                })(),
                auto_recall: Object.prototype.hasOwnProperty.call(storedNow, 'auto_recall') ? storedNow.auto_recall === true : current.auto_recall === true,
                allow_unsafe_root: Object.prototype.hasOwnProperty.call(storedNow, 'allow_unsafe_root') ? storedNow.allow_unsafe_root === true : current.allow_unsafe_root === true,
                memory_root: (() => {
                    const raw = Object.prototype.hasOwnProperty.call(storedNow, 'memory_root')
                        ? storedNow.memory_root
                        : (typeof current.memory_root === 'string' ? current.memory_root : root);
                    if (typeof raw === 'string') {
                        const checked = validateMemoryRootValue(raw);
                        if (checked.ok)
                            return checked.value;
                    }
                    return root;
                })(),
                auto_extract: Object.prototype.hasOwnProperty.call(storedNow, 'auto_extract') ? storedNow.auto_extract === true : current.auto_extract !== false,
                auto_confirm: Object.prototype.hasOwnProperty.call(storedNow, 'auto_confirm') ? storedNow.auto_confirm === true : current.auto_confirm !== false,
                extract_idle_minutes: Number.isInteger(Object.prototype.hasOwnProperty.call(storedNow, 'extract_idle_minutes') ? storedNow.extract_idle_minutes : current.extract_idle_minutes) ? (Object.prototype.hasOwnProperty.call(storedNow, 'extract_idle_minutes') ? storedNow.extract_idle_minutes : current.extract_idle_minutes) : 10,
                extract_min_messages: Number.isInteger(Object.prototype.hasOwnProperty.call(storedNow, 'extract_min_messages') ? storedNow.extract_min_messages : current.extract_min_messages) ? (Object.prototype.hasOwnProperty.call(storedNow, 'extract_min_messages') ? storedNow.extract_min_messages : current.extract_min_messages) : 6,
                memory_max_entries: Number.isInteger(Object.prototype.hasOwnProperty.call(storedNow, 'memory_max_entries') ? storedNow.memory_max_entries : current.memory_max_entries) ? (Object.prototype.hasOwnProperty.call(storedNow, 'memory_max_entries') ? storedNow.memory_max_entries : current.memory_max_entries) : DEFAULT_CONFIG.memory_max_entries,
                nebula_bg: liveUi ? liveUi.nebula : current.nebula_bg !== false,
                nebula_opacity: liveUi ? liveUi.nebulaOpacity : (typeof current.nebula_opacity === 'number' ? current.nebula_opacity : 0.46),
                theme: liveUi && typeof liveUi.theme === 'string' ? liveUi.theme : 'paper',
            };
            if (req.method === 'GET' || req.method === 'HEAD') {
                if (refuseCrossOrigin(req, res))
                    return;
                log.debug('配置读取', view);
                send(200, { ok: true, editable: Boolean(editor) && Boolean(entry), config: view });
                return;
            }
            if (req.method !== 'POST') {
                send(405, { ok: false, problem: '只支持 GET / POST' });
                return;
            }
            if (refuseCrossOrigin(req, res))
                return;
            // 外观项只写 .ui.json，不需要 configEditor；不能因为缺它就连主题/透明度都存不了。
            // 只有「纯行为项」的保存才必须有 configEditor（下面 behaviour 分支会再判一次）。
            const editorMissing = !editor || !entry;
            const patch = await readJsonBody(req);
            if (patch === BODY_TOO_LARGE) {
                send(413, { ok: false, problem: `请求体超过 ${MAX_BODY_BYTES} 字节上限` });
                return;
            }
            if (patch === null) {
                send(400, { ok: false, problem: '请求体不是合法的 JSON 对象' });
                return;
            }
            // 只接受面板上暴露的键，内部调参项不允许从这里改；
            // 行为项还必须过类型校验，否则坏值会在重启后让插件整体失活。
            // 出现未知键直接拒绝，不静默丢弃——静默丢弃会让调用方以为改成功了。
            const known = new Set([...Object.keys(BEHAVIOUR_SCHEMA), 'nebula_bg', 'nebula_opacity', 'theme']);
            const unknown = Object.keys(patch).filter(key => !known.has(key));
            if (unknown.length > 0) {
                send(400, { ok: false, problem: `不允许的配置项：${unknown.join(', ')}` });
                return;
            }
            const uiOnly = {};
            if (Object.prototype.hasOwnProperty.call(patch, 'nebula_bg')) {
                if (typeof patch.nebula_bg !== 'boolean') {
                    send(400, { ok: false, problem: 'nebula_bg 必须是布尔值' });
                    return;
                }
                uiOnly.nebula_bg = patch.nebula_bg;
            }
            if (Object.prototype.hasOwnProperty.call(patch, 'nebula_opacity')) {
                const opacity = patch.nebula_opacity;
                if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
                    send(400, { ok: false, problem: 'nebula_opacity 必须是 0 到 1 的数值' });
                    return;
                }
                uiOnly.nebula_opacity = opacity;
            }
            if (Object.prototype.hasOwnProperty.call(patch, 'theme')) {
                if (typeof patch.theme !== 'string' || !THEME_IDS.includes(patch.theme)) {
                    send(400, { ok: false, problem: `theme 必须是以下之一：${THEME_IDS.join(', ')}` });
                    return;
                }
                uiOnly.theme = patch.theme;
            }
            const behaviourPatch = {};
            for (const key of Object.keys(BEHAVIOUR_SCHEMA)) {
                if (Object.prototype.hasOwnProperty.call(patch, key))
                    behaviourPatch[key] = patch[key];
            }
            const validated = validateBehaviour(behaviourPatch);
            if (validated.problem !== null) {
                send(400, { ok: false, problem: validated.problem });
                return;
            }
            // 面板上的容量是「档位选择器」，只接受 CAPACITY_TIERS 里的值：
            // 1800 / 2600 / 3400 之外的值（2000、100、5）在面板里根本选不出来。
            // 只收紧这条写盘路径，不动 resolveConfig 的宽松校验——测试与内部调用方
            // 仍会用 2 / 5 / 100 这类小值把容量压到可触发归档。
            if (Object.prototype.hasOwnProperty.call(patch, 'memory_max_entries')
                && !CAPACITY_TIERS.includes(patch.memory_max_entries)
                // 旧 profile 里可能存着非档位的值（历史上是自由整数）。面板提交的是
                // 整份行为项，原样回传这个旧值时不能报错，否则用户永远改不动别的开关。
                // 只拒绝「改成另一个非档位值」。
                && patch.memory_max_entries !== (readStoredSettings(root).memory_max_entries ?? DEFAULT_CONFIG.memory_max_entries)) {
                send(400, { ok: false, problem: `容量档位只能是 ${CAPACITY_TIERS.join(' / ')}` });
                return;
            }
            const next = { ...validated.value, ...uiOnly };
            // 外观项写独立文件：不重载插件，下一次请求就生效
            const uiPatch = { ...uiOnly };
            const hasUiPatch = Object.keys(uiPatch).length > 0;
            const behaviour = { ...validated.value };
            const hasBehaviour = Object.keys(behaviour).length > 0;
            if (hasBehaviour && editorMissing) {
                send(400, { ok: false, problem: '当前 profile 无法保存行为配置' });
                return;
            }
            // 先让启动期的自动导入/整合跑完再改配置/迁移，避免迁移复制时另一任务正在写旧库。
            await dailyTasksGate;
            // 记忆目录变更：先把现有记忆迁到新位置，再写配置。
            // 目标已有记忆库（有 INDEX.md）就视为「切换到那个库」，不覆盖、不迁移。
            let migration = null;
            if (hasBehaviour && Object.prototype.hasOwnProperty.call(next, 'memory_root')) {
                const nextRoot = resolveMemoryRoot(typeof next.memory_root === 'string' ? next.memory_root : '');
                if (nextRoot !== root) {
                    if (existsSync(join(nextRoot, 'INDEX.md'))) {
                        // 「切换到已有的库」以前只看有没有 INDEX.md 就接受：不跑路径校验、
                        // 不判嵌套、也不管可读性。于是面板能把根切到网络盘/同步盘、
                        // 切到当前库的子目录（库就变成自己的一部分），或者切到根本读不了的目录。
                        const targetCheck = checkMemoryRoot(nextRoot, {
                            allowUnsafe: next.allow_unsafe_root === true || effective.allow_unsafe_root === true,
                        });
                        const targetProblems = [...targetCheck.problems];
                        if (isWithin(root, nextRoot))
                            targetProblems.push('目标目录位于当前记忆库内部：切换后库会把自己当成内容');
                        if (targetProblems.length > 0) {
                            log.warn('切换记忆库被拒绝', { target: nextRoot, problems: targetProblems });
                            send(400, {
                                ok: false,
                                problem: `目标记忆库不可用：${targetProblems.join('；')}`,
                                problems: targetProblems,
                                warnings: targetCheck.warnings,
                            });
                            return;
                        }
                        if (targetCheck.warnings.length > 0)
                            log.warn('切换记忆库有告警', { target: nextRoot, warnings: targetCheck.warnings });
                        migration = { kind: 'existing', target: nextRoot, warnings: targetCheck.warnings };
                    }
                    else {
                        // 面板改目录是用户本人的操作（多数经系统文件夹选择器），
                        // 因此这里把用户刚选的那个目录本身当作一次性白名单；
                        // 模型调 memory_relocate 仍然受 allowed_relocate_roots 约束。
                        const panelConfig = {
                            ...resolved,
                            allowed_relocate_roots: [nextRoot, ...resolved.allowed_relocate_roots],
                        };
                        const move = await relocateMemory({
                            root,
                            target: typeof next.memory_root === 'string' && next.memory_root.trim() !== '' ? next.memory_root : nextRoot,
                            config: panelConfig,
                            allowUnsafeTarget: next.allow_unsafe_root === true || effective.allow_unsafe_root === true,
                        });
                        if (!move.ok) {
                            log.warn('记忆迁移失败', { target: nextRoot, problems: move.problems });
                            send(400, {
                                ok: false,
                                problem: `记忆迁移失败：${move.problems.join('；') || '未知原因'}`,
                                problems: move.problems,
                                warnings: move.warnings,
                            });
                            return;
                        }
                        migration = {
                            kind: 'migrated',
                            target: move.target,
                            copiedFiles: move.copiedFiles,
                            copiedBytes: move.copiedBytes,
                            rowsBefore: move.rowsBefore,
                            rowsAfter: move.rowsAfter,
                            warnings: move.warnings,
                        };
                    }
                }
            }
            // 一次保存是一个逻辑事务（M3）：外观、旧根/目标根的行为配置要么一起生效，要么一起回滚。
            // 目标库（迁移/切换目标）先写，旧库后写；任一步失败按快照回滚所有已写文件，
            // 迁移出的新副本整个清掉，旧库保持请求前状态，不能让磁盘与响应各说各话。
            const targetRoot = migration !== null && migration.target !== root ? migration.target : null;
            const writeRoots = targetRoot === null ? [root] : [targetRoot, root];
            const uiSnapshots = new Map();
            const settingsSnapshots = new Map();
            for (const writeRoot of writeRoots) {
                uiSnapshots.set(writeRoot, await readUiSnapshot(writeRoot));
                settingsSnapshots.set(writeRoot, await readFileSnapshot(join(writeRoot, '.settings.json')));
            }
            const writtenUiRoots = [];
            const writtenSettingsRoots = [];
            let failure = null;
            if (hasUiPatch) {
                for (const writeRoot of writeRoots) {
                    try {
                        await writeUiSettings(writeRoot, uiPatch);
                        writtenUiRoots.push(writeRoot);
                    }
                    catch (error) {
                        failure = { category: '外观配置写入失败', cause: error };
                        break;
                    }
                }
            }
            if (failure === null && hasBehaviour) {
                for (const writeRoot of writeRoots) {
                    try {
                        writeStoredSettings(writeRoot, behaviour);
                        writtenSettingsRoots.push(writeRoot);
                    }
                    catch (error) {
                        failure = { category: '行为配置写入失败', cause: error };
                        break;
                    }
                }
            }
            if (failure !== null) {
                const rollbackFailures = [];
                // 迁移出的新副本直接整个移除（原库仍完整保留）；其余已写文件逐个恢复请求前快照。
                for (const writeRoot of [...writtenSettingsRoots].reverse()) {
                    if (migration !== null && migration.kind === 'migrated' && writeRoot === targetRoot)
                        continue;
                    try {
                        await restoreFileSnapshot(join(writeRoot, '.settings.json'), settingsSnapshots.get(writeRoot));
                    }
                    catch {
                        rollbackFailures.push(`行为配置回滚失败(${writeRoot})`);
                    }
                }
                for (const writeRoot of [...writtenUiRoots].reverse()) {
                    if (migration !== null && migration.kind === 'migrated' && writeRoot === targetRoot)
                        continue;
                    try {
                        await restoreFileSnapshot(join(writeRoot, '.ui.json'), uiSnapshots.get(writeRoot));
                    }
                    catch {
                        rollbackFailures.push(`外观配置回滚失败(${writeRoot})`);
                    }
                }
                if (migration !== null && migration.kind === 'migrated') {
                    try {
                        await rm(migration.target, { recursive: true, force: true });
                    }
                    catch {
                        rollbackFailures.push(`迁移副本清理失败(${migration.target})`);
                    }
                }
                const detail = errorMessage(failure.cause);
                log.error('配置保存失败', { category: failure.category, message: detail, rollbackFailures });
                send(400, {
                    ok: false,
                    problem: rollbackFailures.length === 0
                        ? failure.category
                        : `${failure.category}，且回滚不完整，需人工处理：${rollbackFailures.join('、')}`,
                    ...(rollbackFailures.length === 0 ? {} : { rollbackIncomplete: true, rollbackFailures }),
                });
                return;
            }
            // 顺带写进 profile，便于用户查看（不依赖它生效）；失败必须可见（日志 + 响应标注）。
            let profileSynced;
            const warnings = [...(migration?.warnings ?? [])];
            if (hasBehaviour && editor && entry) {
                try {
                    await editor.edit(entry, configRow => ({ ...configRow, ...behaviour }));
                    profileSynced = true;
                }
                catch (error) {
                    profileSynced = false;
                    warnings.push('profile 配置同步失败：文件里的真值已保存，但重启/查看时 profile 可能仍显示旧值');
                    log.warn('profile 配置同步失败', { message: errorMessage(error) });
                }
            }
            log.info('配置保存', { next, restart: hasBehaviour, migration: migration ? migration.kind : null, profileSynced });
            send(200, {
                ok: true, config: next, restart: hasBehaviour || migration !== null, migration,
                ...(profileSynced === undefined ? {} : { profileSynced }),
                ...(warnings.length === 0 ? {} : { warnings }),
            });
        },
    }));
    // 面板「选择文件夹」：宿主有原生目录选择器就直接开系统对话框。
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: '/plugins/dsh-memory/pick-folder',
        handler: async (req, res) => {
            const send = (code, payload) => {
                res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(payload));
            };
            await startupGate;
            if (req.method !== 'POST') {
                send(405, { ok: false, problem: '只支持 POST' });
                return;
            }
            if (refuseCrossOrigin(req, res))
                return;
            const picker = (typeof ctx.get === 'function' ? ctx.get('directoryPicker') : undefined);
            let capability = null;
            try {
                capability = picker && typeof picker.capability === 'function' ? picker.capability() : null;
            }
            catch {
                capability = null;
            }
            if (!capability || capability.kind !== 'native' || typeof capability.pick !== 'function') {
                send(501, { ok: false, problem: '当前环境不支持系统文件夹选择，请直接输入路径' });
                return;
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 120000);
            try {
                const picked = await capability.pick(controller.signal);
                if (typeof picked !== 'string' || picked.trim() === '') {
                    send(200, { ok: true, path: null, cancelled: true });
                    return;
                }
                send(200, { ok: true, path: picked });
            }
            catch (error) {
                log.error('文件夹选择器失败', { message: errorMessage(error) });
                send(500, { ok: false, problem: errorCategory(error, '打开文件夹选择器失败') });
            }
            finally {
                clearTimeout(timer);
            }
        },
    }), 'dsh-memory pick folder');
    // 工具是可选能力：没有 tools 服务时只保留面板，不让整个插件失活。
    const tools = (typeof ctx.get === 'function' ? ctx.get('tools') : undefined);
    if (tools !== undefined && tools !== null) {
        for (const definition of createMemoryTools(root, resolved)) {
            // 写入门闩：模型工具调用（remember/import/backup/restore/relocate/reclaim 等）
            // 必须等启动事务恢复结束，不能与恢复并发改写同一批受管文件。
            const gated = {
                ...definition,
                async execute(args, exec) {
                    await startupGate;
                    return definition.execute(args, exec);
                },
            };
            ctx.effect(() => tools.register(gated));
        }
    }
    // 崩溃恢复 + 整点归档 + 落后小时补跑，全部由调度器随宿主生命周期管理。
    if (effective.auto_archive !== false) {
        log.info('自动归档已启用');
        // 调度器在归档锁内恢复未完成事务，恢复结束才补跑归档；它的启动 Promise 就是写入门闩。
        startupGate = Promise.resolve(startArchiveLifecycle(ctx, root, resolved, { log })).then(() => undefined, error => {
            log.error('自动归档启动失败', { message: errorMessage(error) });
        });
    }
    else {
        log.info('自动归档已关闭，仅做事务恢复');
        // 即使不调度归档，启动时仍要持锁恢复未完成事务；失败记录日志，不再静默吞错。
        startupGate = recoverStartupTransactions(root, resolved, log);
    }
    // 自动召回：每次请求注入相关记忆并记录命中。默认关闭——它会增加每个请求的上下文。
    if (effective.auto_recall === true) {
        log.info('自动召回已启用');
        void import("../adapters/recall-source.js")
            .then(module => module.apply(ctx, effective))
            .catch(error => log.error('自动召回挂载失败', { message: error && error.message ? error.message : String(error) }));
    }
    else {
        log.debug('自动召回未启用');
    }
    // 自动提取：默认直接写正式库（用户只看到记住的结果）；auto_confirm:false 时退回 inbox 等确认
    if (effective.auto_extract !== false) {
        const autoConfirm = effective.auto_confirm !== false;
        log.info('自动提取已启用', {
            idleMinutes: effective.extract_idle_minutes,
            minMessages: effective.extract_min_messages,
            autoConfirm,
        });
        const llm = (typeof ctx.get === 'function' ? ctx.get('llm') : undefined);
        const modelSelection = (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined);
        const extractor = createAutoExtractor({
            root,
            ...(llm === undefined ? {} : { llm }),
            config: { ...effective, auto_confirm: autoConfirm },
            log,
            resolveModel: () => {
                const selection = modelSelection && typeof modelSelection.currentSelection === 'function'
                    ? modelSelection.currentSelection()
                    : undefined;
                return selection && selection.provider && selection.model
                    ? { provider: selection.provider, model: selection.model }
                    : undefined;
            },
            saveCandidate: async (candidate, meta) => {
                await startupGate;
                return rememberCandidate(root, candidate, {
                    config: resolved,
                    now: meta.at,
                    // 提取侧生成受限长+哈希的 runId；旧调用方/旧测试未带时按同一规则补算。
                    runId: meta.runId ?? autoExtractRunId(meta.at, meta.sessionId),
                });
            },
        });
        // 每个会话在插件重启后第一次出现时，先把已有历史补进缓冲：
        // 否则重启前聊过的偏好一律看不到，自动提取等于从零开始。
        const seeded = new Set();
        ctx.effect(() => {
            // 逐条吃会话事件：pre-step 只带「本次新消息」，拿不到助手回复；
            // session/event 是提交后的事件流，user/message 与 assistant/message 都在这里出现。
            const off = typeof ctx.on === 'function'
                ? ctx.on('session/event', (session, event) => {
                    if (!session || !event)
                        return;
                    const header = session.header;
                    if (header && header.origin === 'subagent')
                        return;
                    if (!seeded.has(session.id)) {
                        seeded.add(session.id);
                        try {
                            const history = typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
                            if (Array.isArray(history) && history.length > 0)
                                extractor.recordBatch(session.id, history);
                        }
                        catch {
                            // 历史补录失败不影响后续逐条记录
                        }
                    }
                    let message = null;
                    if (event.type === 'user/message')
                        message = event.data;
                    else if (event.type === 'assistant/message' && event.data)
                        message = event.data.message;
                    if (!message)
                        return;
                    extractor.recordBatch(session.id, [message]);
                })
                : undefined;
            // 回合结束时主动结算一次：用户不用点任何按钮，聊完就有记忆。
            const offTurn = typeof ctx.on === 'function'
                ? ctx.on('agent/turn-stopping', (payload) => {
                    const agent = payload && payload.agent;
                    const sessionId = agent && agent.session ? agent.session.id : '';
                    if (!sessionId)
                        return;
                    void extractor.extractSession(sessionId, { force: true }).catch(() => undefined);
                })
                : undefined;
            return () => {
                off?.();
                offTurn?.();
                extractor.dispose();
            };
        });
        // 面板上的「立即提取」：不等空闲，直接把当前缓冲扫一遍。
        ctx.effect(() => ctx.webServer.register({
            kind: 'exact',
            path: '/plugins/dsh-memory/extract',
            handler: async (req, res) => {
                const send = (code, payload) => {
                    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
                    res.end(JSON.stringify(payload));
                };
                if (req.method !== 'POST') {
                    send(405, { ok: false, problem: '只支持 POST' });
                    return;
                }
                if (refuseCrossOrigin(req, res))
                    return;
                try {
                    await startupGate;
                    const results = await extractor.flush({ force: true });
                    log.info('手动提取完成', { results });
                    send(200, { ok: true, results });
                }
                catch (error) {
                    log.error('手动提取失败', { message: errorMessage(error) });
                    send(500, { ok: false, problem: errorCategory(error, '提取失败') });
                }
            },
        }), 'dsh-memory extract');
        extractor.start();
    }
    else {
        log.debug('自动提取未启用');
    }
    // 面板「一键回收空间」：把可回收的条目合并/移除，直到空闲容量回到目标比例。
    // 注册在自动提取开关之外——回收是独立维护动作，没启用提取时也该能用。
    // 不加 applying / 登录等守卫：reclaimSpace 内部自己持锁；这里只管同源与入参。
    ctx.effect(() => ctx.webServer.register({
        kind: 'exact',
        path: RECLAIM_PATH,
        handler: async (req, res) => {
            const send = (code, payload) => {
                res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(payload));
            };
            if (refuseCrossOrigin(req, res))
                return;
            if (req.method !== 'POST') {
                send(405, { ok: false, problem: '只支持 POST' });
                return;
            }
            await startupGate;
            await dailyTasksGate;
            const body = await readJsonBody(req);
            if (body === BODY_TOO_LARGE) {
                send(413, { ok: false, problem: `请求体超过 ${MAX_BODY_BYTES} 字节上限` });
                return;
            }
            if (body === null) {
                send(400, { ok: false, problem: '请求体不是合法的 JSON 对象' });
                return;
            }
            // 可选目标空闲比例，缺省 0.1；开区间避免「0 = 不回收」「1 = 清空库」两种边界。
            const rawRatio = Object.prototype.hasOwnProperty.call(body, 'target_free_ratio')
                ? body.target_free_ratio
                : 0.1;
            if (typeof rawRatio !== 'number' || !Number.isFinite(rawRatio) || rawRatio <= 0 || rawRatio >= 1) {
                send(400, { ok: false, problem: 'target_free_ratio 必须是 0 到 1 之间的数值' });
                return;
            }
            try {
                // 静态 import：reclaim.js 随包发布，缺文件时插件本身就不该装起来。
                const result = await reclaimSpace(root, {
                    config: resolved,
                    now: new Date().toISOString(),
                    targetFreeRatio: rawRatio,
                });
                // 透传 reclaimSpace 的返回值；skipped 只在它给出时出现（无可回收条目等）。
                const { merged, removed, trashed, rows, capacity, skipped } = result ?? {};
                send(200, {
                    ok: true,
                    merged,
                    removed,
                    trashed,
                    rows,
                    capacity,
                    ...(skipped === undefined ? {} : { skipped }),
                });
            }
            catch (error) {
                if (isReclaimConflictError(error)) {
                    log.warn('空间回收冲突', { code: error.code, progress: error.progress });
                    send(409, {
                        ok: false,
                        code: error.code,
                        busy: error.busy,
                        problem: error.message,
                        progress: error.progress,
                    });
                    return;
                }
                log.error('空间回收失败', { message: errorMessage(error) });
                send(500, { ok: false, problem: errorCategory(error, '空间回收失败') });
            }
        },
    }), 'dsh-memory reclaim');
    // 启动任务串行链（H5）：恢复 + 到期归档补跑（startupGate）之后，先自动导入，再自动整合。
    // 之前两者各自 afterStartupTick 并发启动，必然抢同一把归档锁；锁竞争被当成失败后
    // 还照样写「今日已完成」，导致当天自动任务静默跳过。现在按显式顺序 await，失败可见且可重试。
    const runDailyTasks = async () => {
        await afterStartupTick();
        if (disposed)
            return;
        if (effective.auto_import !== false) {
            log.info('自动导入已启用');
            try {
                const result = await autoImportOnFirstRun(root, resolved, undefined, undefined, {
                    shouldStop: () => disposed,
                });
                if (!disposed && result !== undefined && result.ran && result.marked === false) {
                    log.warn('自动导入未完整成功，今日稍后会重试', {
                        imported: result.imported, failed: result.failed ?? 0,
                    });
                }
            }
            catch (error) {
                // 尽力而为：扫描失败、锁等待超时、格式错误都不应让插件失活；不写完成标记，下次启动重试。
                if (!disposed)
                    log.warn('自动导入失败', { message: errorMessage(error) });
            }
        }
        if (disposed)
            return;
        // 记忆整合：每天第一次启动遍历全库，把相似度高的记忆合成一条。
        // 排在自动导入之后，导入进来的重复条目当天就能被合并。
        if (effective.auto_consolidate !== false) {
            const consolidateThreshold = typeof effective.consolidate_threshold === 'number'
                && Number.isFinite(effective.consolidate_threshold)
                && effective.consolidate_threshold > 0 && effective.consolidate_threshold < 1
                ? effective.consolidate_threshold
                : 0.58;
            log.info('记忆整合已启用', { threshold: consolidateThreshold });
            try {
                const result = await consolidateOnFirstRun(root, resolved, consolidateThreshold, undefined, {
                    shouldStop: () => disposed,
                });
                if (disposed || result === undefined)
                    return;
                if (result.ran && (result.merged ?? 0) > 0) {
                    log.info('记忆整合完成', {
                        clusters: result.clusters, merged: result.merged, merges: result.merges,
                    });
                }
                else if (result.ran) {
                    log.debug('记忆整合：本轮没有可合并的条目', { clusters: result.clusters });
                }
                else if (result.reason === 'failed' || result.problem !== undefined) {
                    // 之前整合失败只返回 {ran:false, reason:'failed'}，调用方静默无视：用户与日志都看不到。
                    log.warn('记忆整合失败', { message: result.problem ?? '未知原因' });
                }
            }
            catch (error) {
                if (!disposed)
                    log.warn('记忆整合失败', { message: errorMessage(error) });
            }
        }
    };
    dailyTasksGate = runDailyTasks().catch(error => {
        if (!disposed)
            log.warn('启动每日任务失败', { message: error && error.message ? error.message : String(error) });
    });
}
