/**
 * 备份与恢复（v6 §7.3）。
 *
 * 一致性靠归档锁：备份期间持有锁，INDEX、正文、pending、cursor、配额账本与 journal
 * 属于同一逻辑时点。恢复分两段——先校验全部文件哈希，再逐文件原子替换：
 * 任何一份不符就整体拒绝，不做部分恢复。
 *
 * 0.7.2 修复：恢复也持锁并续期；备份目录内的路径用 realpath 判定越界（不再只做词法
 * 检查）；恢复后清掉未消费的命中分片、receipts 与遗留事务日志，避免旧命中被重复强化、
 * 旧事务被重放。
 *
 * 写入审计 M1 + D3：
 *   - 备份与回滚快照先写临时目录、全部落盘并写完 manifest 后再以「独占发布」改名到最终
 *     目录（Windows 上目录 rename 不能替换已有目录，所以最终名先用 mkdir 独占占位）；
 *     默认名精确到毫秒并带随机后缀，手传同 label 已存在就拒绝，绝不覆盖旧备份。
 *   - 受管范围包含 inbox.md 与三份自动任务进度标记；备份成功后若期间有非本模块的写入，
 *     备份内容与 manifest 不匹配，整个临时目录作废，不会发布半新半旧的快照。
 *   - 恢复的清理与回滚不再吞掉任何一步失败：任一步失败都会明确报「回滚不完整」并保留
 *     快照目录；只有全部成功才宣称「已按 … 回滚」。
 *
 * 与 v6 的差异：Node 没有内置 zip，备份是 `<root>/backups/<时间>/` 目录 + `manifest.json`，
 * 不是 `.zip`。manifest 的结构与校验语义保持一致。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { resolveConfig } from "../config.js";
import { epochMillis } from "../core/time.js";
import { validatePathSegment, validateRelativePath } from "../core/validation.js";
import { writeFileAtomic } from "./atomic.js";
import { mkdirWithinRealRoot, resolveWithinRealRoot, writeFileAtomicWithin, appendFileWithin } from "./containment.js";
import { withArchiveLock } from "./lock.js";
import { assertRootWritable, assertWithin } from "./paths.js";
import { TRASH_STORE } from "./trash.js";
const BACKUP_FILES = [
    'INDEX.md', 'facts.md', 'faded.md', 'pending.md', 'cursor.json',
    '.quota.json', 'hits/.receipts.json', 'reconcile.log',
    // D3：待确认箱与自动任务进度/水位/每日标记随备份一起打包、一起恢复；设置仍单独保存。
    'inbox.md', '.auto-import.json', '.consolidate.json', '.extract.json',
    // 2.6.0：回收站是受管状态，随备份一致打包/恢复（旧备份没有该文件时恢复后一并清理，不留孤儿）。
    TRASH_STORE,
];
const TXN_DIR = '.txn';
const HITS_DIR = 'hits';
const MAX_BACKUP_FILES = 200;
const MAX_BACKUP_FILE_BYTES = 8 * 1024 * 1024;
/** 回收站存储是单文件合集，可能比普通正文大；仅对它放宽上限，其它受管文件仍是 8MB。 */
const MAX_TRASH_STORE_BYTES = 64 * 1024 * 1024;
/** 恢复结束时写入的追加式日志；不属于备份/快照/回滚范围，失败回滚时撤销本轮的追加。 */
const RESTORE_LOG = 'restore.log';
function restoreIoKey(root, runId, now) {
    return `restore:${resolve(root)}\0${runId}\0${epochMillis(now)}`;
}
function backupIoKeyFor(root, label) {
    return `backup:${resolve(root)}\0${label}`;
}
function backupIoMatches(root, label) {
    return backupIo.get(backupIoKeyFor(root, label));
}
/**
 * 仅供回归测试注入底层失败（'backup' 传 createBackup 的 options，'restore' 传 restoreBackup 的 options）。
 * 仅在相同凭据的当前调用内生效，调用结束即移除；不改模块级 fs、不改变生产默认行为。
 */
const backupIo = new Map();
const restoreIo = new Map();
export function injectBackupFaults(root, options, faults) {
    if (options.label === undefined)
        throw new TypeError('测试注入故障时必须显式传 label');
    validatePathSegment(options.label);
    const key = backupIoKeyFor(root, options.label);
    backupIo.set(key, faults);
    return () => { if (backupIo.get(key) === faults)
        backupIo.delete(key); };
}
export function injectRestoreFaults(root, options, faults) {
    const now = options.now ?? new Date().toISOString();
    const runId = options.runId ?? `restore-${Date.parse(now).toString(36)}`;
    const key = restoreIoKey(root, runId, now);
    restoreIo.set(key, faults);
    return () => { if (restoreIo.get(key) === faults)
        restoreIo.delete(key); };
}
function restoreIoFor(root, runId, now) {
    return restoreIo.get(restoreIoKey(root, runId, now)) ?? {};
}
function errorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function sha256(content) {
    return createHash('sha256').update(content, 'utf8').digest('hex');
}
async function readText(path) {
    try {
        return await readFile(path, 'utf8');
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return null;
        throw error;
    }
}
async function lstatOrNull(path) {
    try {
        return await lstat(path);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return null;
        throw error;
    }
}
async function pathExists(path) {
    return (await lstatOrNull(path)) !== null;
}
async function listNames(path) {
    try {
        return await readdir(path);
    }
    catch (error) {
        if (errorCode(error) === 'ENOENT')
            return [];
        throw error;
    }
}
export function backupLabel(at) {
    const millis = epochMillis(at);
    const stamp = new Date(millis).toISOString()
        .slice(0, 23).replace('T', '-').replace(/:/g, '-').replace('.', '-');
    return `${stamp}-${randomBytes(4).toString('hex')}`;
}
/**
 * 工具侧只允许按"备份目录名"恢复，不接受任意绝对路径：
 * 标签必须是单个合法路径片段，目录固定拼在 `<root>/backups/` 下。
 */
export function resolveBackupDir(root, label) {
    validatePathSegment(label);
    return join(root, 'backups', label);
}
/**
 * 把已完整写入 manifest 的临时目录发布到已用 mkdir 独占占位的最终目录。
 * Windows 的 rename 不能把目录替换到一个已存在（即使为空）的目录上，所以这里先对
 * 空占位目录 rmdir 再 rename；占位目录一旦被别人写入内容，rmdir 会失败而不会删数据。
 */
async function defaultPublishDirectory(tempDir, finalDir) {
    await rmdir(finalDir);
    await rename(tempDir, finalDir);
}
export async function createBackup(root, options, config = resolveConfig()) {
    assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
    const label = options.label ?? backupLabel(options.now);
    if (options.label !== undefined)
        validatePathSegment(options.label);
    const lockDir = join(root, '.lock');
    return withArchiveLock(lockDir, {
        runId: options.runId, pid: process.pid, acquiredAt: options.now, heartbeatAt: options.now,
    }, {
        now: options.now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
    }, async () => {
        const publish = backupIoMatches(root, label)?.publish ?? defaultPublishDirectory;
        const backupsDir = await mkdirWithinRealRoot(root, 'backups');
        const backupDir = join(backupsDir, label);
        if (await pathExists(backupDir))
            throw new Error(`备份目录已存在：${label}`);
        const tempDir = join(backupsDir, `.tmp-${randomBytes(16).toString('hex')}`);
        await mkdir(tempDir, { recursive: false });
        let realRoot;
        let realTemp;
        const sources = {};
        const files = {};
        try {
            realRoot = await realpath(root);
            realTemp = await realpath(tempDir);
            // 源文件读取前做包含性校验：父目录或叶子若是符号链接/junction 且最终指向根外就拒绝。
            const readSource = async (relative) => {
                const path = join(root, relative);
                if (await lstatOrNull(path) === null)
                    return null;
                const realSource = await realpath(path);
                assertWithin(realRoot, realSource);
                const info = await lstat(path);
                if (!info.isFile() && !(info.isSymbolicLink() && (await lstat(realSource)).isFile()))
                    throw new TypeError(`备份源不是普通文件：${relative}`);
                const content = await readText(path);
                if (content !== null)
                    await writeFileAtomic(join(realTemp, relative), content);
                return content;
            };
            const managedSnapshot = async () => {
                for (const relative of BACKUP_FILES) {
                    await mkdir(dirname(join(realTemp, relative)), { recursive: true });
                    const content = await readSource(relative);
                    if (content === null) {
                        delete sources[relative];
                        delete files[relative];
                    }
                    else {
                        sources[relative] = content;
                        files[relative] = sha256(content);
                    }
                }
                for (const relative of Object.keys(sources)) {
                    if (relative.startsWith(`${TXN_DIR}/`) || Object.hasOwn(files, relative))
                        continue;
                    await rm(join(realTemp, relative), { force: true });
                    delete sources[relative];
                }
                for (const name of await listNames(join(root, TXN_DIR))) {
                    const relative = `${TXN_DIR}/${name}`;
                    await mkdir(dirname(join(realTemp, relative)), { recursive: true });
                    const content = await readSource(relative);
                    if (content === null) {
                        delete sources[relative];
                        delete files[relative];
                    }
                    else {
                        sources[relative] = content;
                        files[relative] = sha256(content);
                    }
                }
            };
            // 归档锁在顶层封装里才释放，插件自身不会并发写入；但旁路进程可以改源文件。
            // 先在锁定区里完整采集一次，发布前再逐项核对源内容与 manifest 哈希；任何变化整份作废。
            await managedSnapshot();
            for (const relative of BACKUP_FILES) {
                const content = await readSource(relative);
                if (content !== (sources[relative] ?? null))
                    throw new Error(`备份期间文件发生变化，已终止：${relative}`);
            }
            for (const [relative, content] of Object.entries(sources)) {
                if (relative.startsWith(`${TXN_DIR}/`) && await readSource(relative) !== content)
                    throw new Error(`备份期间事务日志发生变化，已终止：${relative}`);
            }
            if ((await listNames(join(root, TXN_DIR))).some(name => !Object.hasOwn(sources, `${TXN_DIR}/${name}`)))
                throw new Error('备份期间事务日志发生变化，已终止');
            const manifest = {
                runId: options.runId,
                archiveVersion: '1',
                createdAt: options.now,
                files,
            };
            await writeFileAtomic(join(realTemp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
            // 最终发布：先 mkdir 独占占住 label（已存在即失败）；默认发布器 rmdir 空占位再 rename
            // 整套 temp（Windows 也不能 rename 到已有目录上），空目录被旁路写入时 rmdir 会失败，
            // 不会清掉别人的内容。任何一步失败都撤销本次发布、清理 temp，绝不覆盖既有目录。
            await mkdir(backupDir, { recursive: false });
            try {
                await publish(realTemp, backupDir);
            }
            catch (error) {
                await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
                throw new Error(`发布备份目录失败：${label}（${errorMessage(error)}）`);
            }
            // 发布成功后再核验一次：默认发布器若遇到占位目录被旁路写入，rmdir 会失败已报错。
            const publishedManifest = await lstatOrNull(join(backupDir, 'manifest.json'));
            if (publishedManifest === null || !publishedManifest.isFile() || publishedManifest.isSymbolicLink()) {
                await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
                throw new Error(`发布备份目录失败：${label}`);
            }
            return { dir: backupDir, manifest };
        }
        catch (error) {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
            throw error;
        }
    });
}
export function parseManifest(text) {
    let data;
    try {
        data = JSON.parse(text);
    }
    catch {
        throw new TypeError('备份 manifest 不是合法 JSON');
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        throw new TypeError('备份 manifest 必须是对象');
    }
    const record = data;
    if (typeof record.runId !== 'string' || record.runId === '')
        throw new TypeError('manifest 的 runId 无效');
    if (typeof record.archiveVersion !== 'string' || record.archiveVersion === '') {
        throw new TypeError('manifest 的 archiveVersion 无效');
    }
    if (typeof record.createdAt !== 'string')
        throw new TypeError('manifest 的 createdAt 无效');
    epochMillis(record.createdAt);
    if (typeof record.files !== 'object' || record.files === null || Array.isArray(record.files)) {
        throw new TypeError('manifest 的 files 必须是对象');
    }
    const entries = Object.entries(record.files);
    if (entries.length > MAX_BACKUP_FILES)
        throw new RangeError(`manifest 文件数超过 ${MAX_BACKUP_FILES} 上限`);
    const files = {};
    for (const [relative, digest] of entries) {
        if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) {
            throw new TypeError(`manifest 中 ${relative} 的哈希无效`);
        }
        // 相对路径必须只由合法片段组成，且不能越界（含符号链接绕过）。
        // 事务日志名是 encodeURIComponent(hour + '#' + version)，含 `%`、`.`，
        // 是合法文件名；validatePathSegment 的字符集比它窄，这里对 .txn/ 下的名字放行。
        try {
            if (relative.startsWith(`${TXN_DIR}/`)) {
                const name = relative.slice(`${TXN_DIR}/`.length);
                if (name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..')
                    throw new RangeError('事务日志名无效');
            }
            else {
                validateRelativePath(relative);
                assertWithin('', relative);
            }
        }
        catch {
            throw new RangeError(`manifest 中 ${relative} 的路径越界`);
        }
        files[relative] = digest;
    }
    return { runId: record.runId, archiveVersion: record.archiveVersion, createdAt: record.createdAt, files };
}
/**
 * 只读校验备份：解析 manifest 并逐个核对可恢复文件的真实路径、大小上限与内容哈希。
 * 不创建目录、不写任何文件，供预览（dry_run / 未确认）与真正恢复共用同一套判据。
 */
async function readVerifiedBackup(backupDir) {
    const manifest = parseManifest(await readFile(join(backupDir, 'manifest.json'), 'utf8'));
    const contents = new Map();
    for (const [relative, expected] of Object.entries(manifest.files)) {
        // 备份里的事务日志不恢复也不能重放：恢复后旧 journal 会覆盖刚恢复的文件。
        // 必须在解析目标路径之前跳过：灾难恢复到空目录时 .txn 根本不存在，
        // 提前 realpath 父目录会直接 ENOENT，让「恢复到新库」的主用例失败。
        if (relative.startsWith(`${TXN_DIR}/`))
            continue;
        // realpath 级包含性：备份目录内的符号链接不能指向外面。
        const source = await resolveWithinRealRoot(backupDir, relative);
        const content = await readFile(source, 'utf8');
        const limit = relative === TRASH_STORE ? MAX_TRASH_STORE_BYTES : MAX_BACKUP_FILE_BYTES;
        if (Buffer.byteLength(content, 'utf8') > limit)
            throw new RangeError(`备份文件超过大小上限：${relative}`);
        if (sha256(content) !== expected)
            throw new Error(`备份文件校验失败：${relative}`);
        contents.set(relative, content);
    }
    return { manifest, contents };
}
/**
 * 只读校验一份备份：manifest 结构、文件数、相对路径、真实路径包含性、大小上限与内容哈希。
 * 失败时抛错；不写盘、不创建目录。`memory_restore` 的预览阶段与 `restoreBackup` 共用它。
 */
export async function verifyBackup(backupDir) {
    return (await readVerifiedBackup(backupDir)).manifest;
}
/** 确认 root 下 relative 的最终真实路径仍在 root 内（新建子目录后也适用的包含性判定）。 */
async function assertInside(root, path) {
    const realRoot = await realpath(root);
    const realTarget = await realpath(path);
    assertWithin(realRoot, realTarget);
}
/**
 * 写回受管文件：默认走包含性更强的 writeFileAtomicWithin（逐级确认新建目录在根内、叶节点
 * 父目录 realpath 在根内）；注入故障时保留注入的 write，但仍先做真实包含性校验。
 */
async function writeWithin(root, relative, target, content, override) {
    if (override !== undefined) {
        await resolveWithinRealRoot(root, relative);
        await override(target, content);
        return;
    }
    await writeFileAtomicWithin(root, relative, content);
}
export async function restoreBackup(root, backupDir, options) {
    const config = resolveConfig(options.config ?? {});
    assertRootWritable(root, { allowUnsafe: config.allow_unsafe_root === true });
    await mkdir(root, { recursive: true });
    // 先全量只读校验，任何一个文件不符都绝不落盘；目标的路径解析与目录创建留到持锁之后。
    const { manifest, contents } = await readVerifiedBackup(backupDir);
    const now = options.now ?? new Date().toISOString();
    const runId = options.runId ?? `restore-${Date.parse(now).toString(36)}`;
    const io = restoreIoFor(root, runId, now);
    const failMkdir = io.mkdir ?? mkdir;
    const failRm = io.rm ?? rm;
    const failCp = io.cp ?? cp;
    const failRename = io.rename ?? rename;
    const rootInfo = await lstatOrNull(root);
    if (rootInfo !== null && rootInfo.isSymbolicLink())
        throw new RangeError('记忆根目录不得是符号链接或 junction（可能被指向根外）');
    const lockDir = join(root, '.lock');
    return withArchiveLock(lockDir, {
        runId, pid: process.pid, acquiredAt: now, heartbeatAt: now,
    }, {
        now, ttlSeconds: config.lock_ttl_s, heartbeatSeconds: config.lock_heartbeat_s,
    }, async (assertHeld) => {
        // 恢复前先给当前状态留一份回滚快照：之前是先删后写，中途失败就是半恢复，
        // hits / receipts / 配额账本已经没了，与「不做部分恢复」的承诺正好相反。
        // 回滚目录用时间 + 随机后缀并独占 mkdir：同一 now 连续两次 restore 各有独立快照，
        // 不会互相覆盖。
        const backupsDir = await mkdirWithinRealRoot(root, 'backups');
        const rollbackDir = join(backupsDir, `.pre-restore-${Date.parse(now).toString(36)}-${randomBytes(24).toString('hex')}`);
        await mkdir(rollbackDir, { recursive: false });
        const realRollback = await realpath(rollbackDir);
        const realRoot = await realpath(root);
        const rollbackFiles = {};
        // 恢复前真实存在的受管文件清单（不含 hits/ 整树与 .txn，它们单独处理）。
        const readSnapshotSource = async (relative) => {
            const path = join(root, relative);
            const info = await lstat(path);
            if (!info.isFile() && !info.isSymbolicLink())
                throw new TypeError(`恢复前受管状态不是普通文件：${relative}`);
            const realPath = await realpath(path);
            assertWithin(realRoot, realPath);
            if (!(await lstat(realPath)).isFile())
                throw new TypeError(`恢复前受管状态不是普通文件：${relative}`);
            const text = await readFile(path, 'utf8');
            const digest = sha256(text);
            const target = join(realRollback, relative);
            await mkdir(dirname(target), { recursive: true });
            if (relative.startsWith(`${TXN_DIR}/`))
                await writeFileAtomic(target, text);
            else
                await writeFileAtomic(target, text);
            rollbackFiles[relative] = digest;
        };
        const snapshotManaged = async (relative) => {
            delete rollbackFiles[relative];
            if (await lstatOrNull(join(root, relative)) === null)
                return;
            await readSnapshotSource(relative);
        };
        // 先给全部受管文件（含 inbox、三份自动任务标记、遗留事务与新增受管文件）写快照，
        // hits/ 整树单独复制；写完后再逐项复核内容未变。
        const snapshotPaths = new Set([
            ...BACKUP_FILES, ...contents.keys(),
        ]);
        const hitsDir = join(root, HITS_DIR);
        const hitsRollback = join(realRollback, HITS_DIR);
        let hitsExisted = false;
        const snapshotAll = async () => {
            for (const name of await listNames(join(root, TXN_DIR))) {
                snapshotPaths.add(`${TXN_DIR}/${name}`);
            }
            for (const relative of snapshotPaths) {
                if (relative === 'hits/.receipts.json')
                    continue;
                await snapshotManaged(relative);
            }
            // hits/ 整树必须进回滚快照：下面会把它整个 rm -r 掉重建。
            // 整树先复制到快照内的独立临时目录再 rename 就位，避免半拷贝的 hits 被当成完整备份。
            const hitsInfo = await lstatOrNull(hitsDir);
            if (hitsInfo !== null) {
                const info = hitsInfo;
                if (!info.isDirectory())
                    throw new TypeError('恢复前 hits 不是目录，拒绝恢复以免丢失命中历史');
                if (info.isSymbolicLink())
                    throw new RangeError('恢复前 hits 是符号链接，拒绝恢复以免把命中历史写回根外或递归复制');
                hitsExisted = true;
                const hitsTemp = join(realRollback, `.hits-tmp-${randomUUID()}`);
                await failCp(hitsDir, hitsTemp, {
                    recursive: true, force: true,
                });
                await rename(hitsTemp, hitsRollback);
            }
        };
        await snapshotAll();
        await writeFileAtomic(join(realRollback, 'manifest.json'), `${JSON.stringify({
            runId: `pre-restore-${runId}`, archiveVersion: '1', createdAt: now, files: rollbackFiles,
        }, null, 2)}\n`);
        // 第二遍对照：若快照期间旁路写动了受管文件，别把不一致的快照当成恢复前状态。
        for (const [relative, digest] of Object.entries(rollbackFiles)) {
            let text = null;
            try {
                text = await readFile(join(root, relative), 'utf8');
            }
            catch {
                text = null;
            }
            if (text === null || sha256(text) !== digest)
                throw new Error(`恢复前快照期间受管文件发生变化，已终止：${relative}`);
        }
        // 恢复真正要清掉的旧状态。目录先整树移到根内、与受管文件同级的隔离名（同盘 rename，
        // 原子且不破坏回滚快照里已经保存的副本），全部成功后再删除隔离目录；这样清理中途
        // 失败时原目录仍可一步步放回，而不是把已经删掉的文件当成可回滚。
        const staleDirs = [join(root, TXN_DIR), join(root, HITS_DIR)];
        const quarantineRoot = join(root, `.restore-quarantine-${randomBytes(12).toString('hex')}`);
        const quarantined = [];
        // 备份时点不存在的受管状态文件：恢复后也必须不存在，不能残留备份之后新增的
        // pending.md / facts.md / faded.md / reconcile.log / inbox.md / 自动任务标记等。
        // 只针对受管文件清单逐个清理（hits/.receipts.json 由 hits/ 整树清理覆盖），不碰备份目录、
        // hits 目录本身或任何未受管文件（含 .settings.json）。
        const absentManaged = BACKUP_FILES.filter(relative => relative !== 'hits/.receipts.json' && !Object.hasOwn(manifest.files, relative));
        const written = [];
        const createdParents = [];
        const removedManaged = new Set();
        const hitsCreatedNow = new Set();
        let logAppended = false;
        let finalizeCommitted = false;
        try {
            await assertHeld();
            for (const path of staleDirs) {
                const info = await lstatOrNull(path);
                if (info === null) {
                    quarantined.push({ original: path, moved: '', existed: false });
                    continue;
                }
                await failMkdir(quarantineRoot, { recursive: true });
                const moved = join(quarantineRoot, relative(root, path));
                await failMkdir(dirname(moved), { recursive: true });
                // 不允许把清理失败伪装成成功：失败会进入下方 catch 走回滚。
                await failRename(path, moved);
                quarantined.push({ original: path, moved, existed: true });
            }
            // 目录原子移走后，受管顶层文件（约定 quota 账本）按普通文件清理；失败同样回滚。
            {
                const quota = join(root, '.quota.json');
                const info = await lstatOrNull(quota);
                if (info !== null) {
                    if (info.isSymbolicLink()) {
                        await failRm(quota, { force: true });
                    }
                    else {
                        await assertInside(root, root);
                        await failRm(quota, { recursive: true, force: true });
                    }
                }
            }
            // hits 目录已清空/重建前先确认根目录仍未变：不会被替换成指向根外的链接。
            for (const relative of absentManaged) {
                const target = join(root, relative);
                const info = await lstatOrNull(target);
                if (info === null)
                    continue;
                if (info.isSymbolicLink()) {
                    // 受管路径本身是链接：只解除链接，不顺着链接删除根外数据。
                    await failRm(target, { force: true });
                    removedManaged.add(relative);
                    continue;
                }
                await assertInside(root, dirname(target));
                const realPath = await realpath(target);
                assertWithin(realRoot, realPath);
                await failRm(realPath, { recursive: true, force: true });
                removedManaged.add(relative);
            }
            for (const [relative, content] of contents) {
                // 目标父目录可能不存在（恢复到空库或 hits/ 刚被清理）：先建出来再做包含性判定。
                const parent = dirname(join(root, relative));
                const parentExisted = parent === root || await lstatOrNull(parent) !== null;
                await mkdir(parent, { recursive: true });
                if (!parentExisted) {
                    const createdDir = parent;
                    if (await pathExists(createdDir)) {
                        createdParents.push(createdDir);
                        if (createdDir === hitsDir)
                            hitsCreatedNow.add(createdDir);
                    }
                }
                const target = join(root, relative);
                const info = await lstatOrNull(target);
                if (info !== null) {
                    // 目标若是符号链接/junction：只解除链接本身，不顺着它写回根外。
                    if (info.isSymbolicLink()) {
                        await assertInside(root, parent);
                        await failRm(target, { force: true });
                    }
                    else if (!info.isFile()) {
                        // 目标不是普通文件（如目录占位）：移除后继续写，真实 I/O 失败交给回滚。
                        await assertInside(root, parent);
                        await failRm(target, { recursive: true, force: true });
                    }
                }
                await assertInside(root, parent);
                await assertHeld();
                await writeWithin(root, relative, target, content, io.write);
                written.push(relative);
            }
            // 现有的恢复语义：恢复后 hits 目录必须存在（即使备份里没有收据）；空库恢复也不会
            // 因为 hits 目录缺失而让收据/命中写入路径落到 ENOENT。
            await mkdirWithinRealRoot(root, HITS_DIR);
            // 全部恢复文件写成功之后才删除隔离的旧目录。若这里删失败，最终恢复已成功：新内容
            // 保持在位，但残留隔离目录不能被当成成功而静默忽略——抛出的错误明确说明人工处理。
            try {
                for (const entry of quarantined) {
                    if (entry.existed)
                        await failRm(entry.moved, { recursive: true, force: true });
                }
                await failRm(quarantineRoot, { recursive: true, force: true });
            }
            catch (cleanupError) {
                throw new Error(`恢复文件已写入，但清理隔离的旧目录失败，需人工处理：${errorMessage(cleanupError)}；隔离目录：${quarantineRoot}；回滚快照：${rollbackDir}`);
            }
            finalizeCommitted = true;
            await assertHeld();
            await appendFileWithin(root, RESTORE_LOG, `${now} restore ${backupDir} files=${contents.size}\n`);
            logAppended = true;
            return { restored: [...contents.keys()], manifest, rollbackDir };
        }
        catch (error) {
            if (finalizeCommitted) {
                throw error instanceof Error
                    ? error
                    : new Error(`恢复文件已写入，但清理隔离的旧目录失败，需人工处理：${errorMessage(error)}`);
            }
            // 写盘/清理失败：按恢复前快照回滚，并把每一步回滚的真实结果汇总；任一步失败都要
            // 明确报「回滚不完整，需人工处理」并保留快照目录，绝不宣称「已按 … 回滚」。
            const failures = [];
            const attempt = async (label, action) => {
                try {
                    await action();
                }
                catch (failure) {
                    failures.push(`${label}（${errorMessage(failure)}）`);
                }
            };
            // 1) 被整体移到隔离区的旧目录（.txn 与 hits）：
            //    - 如果原目录还没删除，整树 rename 放回是原子且保留全部内容；
            //    - 若隔离目录已被部分删除，则用恢复前快照 hitsRollback 重建 hits；.txn 快照
            //      位于 rollbackFiles 里会逐份回写。不在隔离区的 hits 走快照的 rm/cp。
            for (const entry of quarantined) {
                await attempt(`恢复 ${relative(root, entry.original)}`, async () => {
                    const currentOriginal = await lstatOrNull(entry.original);
                    if (!entry.existed) {
                        if (currentOriginal !== null) {
                            if (currentOriginal.isSymbolicLink())
                                await failRm(entry.original, { force: true });
                            else
                                await failRm(entry.original, { recursive: true, force: true });
                        }
                        return;
                    }
                    const movedExists = await pathExists(entry.moved);
                    if (movedExists) {
                        if (currentOriginal !== null) {
                            if (currentOriginal.isSymbolicLink())
                                await failRm(entry.original, { force: true });
                            else
                                await failRm(entry.original, { recursive: true, force: true });
                        }
                        await failRename(entry.moved, entry.original);
                        return;
                    }
                    if (entry.original !== hitsDir)
                        return; // .txn 已进入快照的逐文件回写路径，若隔离区被清空则由快照重建
                    if (currentOriginal !== null) {
                        if (currentOriginal.isSymbolicLink())
                            await failRm(entry.original, { force: true });
                        else
                            await failRm(entry.original, { recursive: true, force: true });
                    }
                    if (hitsExisted)
                        await failCp(hitsRollback, entry.original, { recursive: true, force: true });
                });
            }
            // 1b) 如果 hits 从未存在过隔离记录（恢复前就不存在），清理本次新建的 hits 不走这里，
            // 由下面的 hitsCreatedNow 空目录清理兜底；若部分文件已写入而未能隔离，也不动未跟踪的目录。
            // 2) 清理本次新建或本次删除了但快照里不存在的受管文件；3) 回写快照里存在的受管文件（先
            //    清除可能的目录占位再写）。对快照缺失/损坏/写回失败全部记入 failures。
            const cleanTargets = new Set([
                ...written.filter(relative => !Object.hasOwn(rollbackFiles, relative)),
                ...removedManaged,
            ]);
            for (const relative of cleanTargets) {
                // hits/ 整树由上面的隔离 rename / hitsRollback cp 全权负责；记在 written 里的
                // hits/.receipts.json 曾被 snapshotManaged 特意跳过，不在这里当“新文件”删除。
                if (relative.startsWith(`${HITS_DIR}/`))
                    continue;
                await attempt(`清理 ${relative}`, async () => {
                    const target = join(root, relative);
                    await assertInside(root, dirname(target));
                    await failRm(target, { recursive: true, force: true });
                });
            }
            for (const [relative, digest] of Object.entries(rollbackFiles)) {
                await attempt(`回写 ${relative}`, async () => {
                    const content = await readFile(join(realRollback, relative), 'utf8');
                    if (sha256(content) !== digest)
                        throw new Error('回滚快照校验失败');
                    const target = join(root, relative);
                    // hits/ 已由 hitsRollback / 隔离目录整树放回：绝不再对 hits 下单个文件做 rm。
                    // Windows 上对另一个仍是链接/重解析点的目录子树执行 rm 可能删掉整个 hits。
                    if (relative.startsWith(`${HITS_DIR}/`))
                        return;
                    await mkdir(dirname(target), { recursive: true });
                    await assertInside(root, dirname(target));
                    await failRm(target, { recursive: true, force: true });
                    await writeWithin(root, relative, target, content, io.write);
                });
            }
            // 若 hits 隔离区在部分删除后才失败，上面已用 hitsRollback 重建；若 cp 重建失败但隔离
            // 区仍有残留，把残留 hits 目录也一并恢复回来，避免误删它们。
            for (const entry of quarantined) {
                if (entry.original !== hitsDir || !entry.existed)
                    continue;
                if (!failures.some(line => line.includes('恢复 hits')))
                    continue;
                if (await pathExists(entry.moved)) {
                    await attempt('放回残留 hits', async () => {
                        const movedBack = join(realRollback, `.hits-partial-${randomUUID()}`);
                        await failCp(entry.moved, movedBack, { recursive: true, force: true });
                        const current = await lstatOrNull(hitsDir);
                        if (current !== null) {
                            if (current.isSymbolicLink())
                                await failRm(hitsDir, { force: true });
                            else
                                await failRm(hitsDir, { recursive: true, force: true });
                        }
                        await failRename(movedBack, hitsDir);
                    });
                }
            }
            // 4) 本次已追加的 restore.log 行要移除：整文件不在快照里，最可靠的是重写为恢复前内容。
            if (logAppended) {
                await attempt('撤销 restore.log', async () => {
                    await failRm(join(root, RESTORE_LOG), { force: true });
                });
            }
            // 5) 本次为恢复新建、快照里没有内容的空父目录不要留在库里。hits 目录由上面的
            //    快照/隔离回放规则处理，不能在这里当作空目录删掉（否则会把刚放回的 hits 删掉）。
            for (const parent of [...createdParents].filter(dir => dir !== hitsDir && !dirname(dir).startsWith(hitsDir)).sort((a, b) => b.length - a.length)) {
                await attempt('清理空目录', async () => {
                    await failRm(parent, { recursive: true, force: true }).catch(async (error) => {
                        if (errorCode(error) === 'ERR_FS_EISDIR')
                            await rmdir(parent);
                        else
                            throw error;
                    });
                });
            }
            for (const dir of [...hitsCreatedNow].sort((a, b) => b.length - a.length)) {
                // hits 的保留/删除由 quarantined 与快照规则负责；这里只在“本次新建且已被写空”
                // 且恢复前根本没有 hits 时清理，不能被当普通 createdParents 误删。
                const info = await lstatOrNull(dir);
                if (info === null || info.isSymbolicLink() || hitsExisted)
                    continue;
                const remaining = await readdir(dir).catch(() => []);
                if (remaining.length > 0)
                    continue;
                await attempt('清理本次新建 hits 目录', async () => {
                    await failRm(dir, { recursive: true, force: true }).catch(async (error) => {
                        if (errorCode(error) === 'ERR_FS_EISDIR')
                            await rmdir(dir);
                        else
                            throw error;
                    });
                });
            }
            // 6) 清空后的隔离根：所有旧目录已放回或不再需要时删除它；非空保留让用户可人工处置。
            await attempt('清理隔离目录', async () => {
                // 先按目录逐个删掉已成功回放/不再需要的空子目录与根，再 rmdir；
                // Windows 上 rm(dir,{force}) 对目录返回 EISDIR，必须用 recursive:true 或 rmdir。
                if (await pathExists(quarantineRoot)) {
                    for (const entry of quarantined) {
                        const rel = entry.moved === '' ? '' : relative(quarantineRoot, entry.moved).split(/[\\/]/)[0] ?? '';
                        if (rel !== '') {
                            const target = join(quarantineRoot, rel);
                            if (await pathExists(target))
                                await failRm(target, { recursive: true, force: true });
                        }
                    }
                    await failRm(quarantineRoot, { recursive: true, force: true });
                }
            });
            if (failures.length > 0) {
                throw new Error(`恢复失败，回滚不完整，需人工处理；快照保留在 ${rollbackDir}。`
                    + `失败步骤：${failures.join('；')}。原始错误：${errorMessage(error)}`);
            }
            throw new Error(`恢复失败，已按 ${rollbackDir} 回滚：${errorMessage(error)}`);
        }
    });
}
