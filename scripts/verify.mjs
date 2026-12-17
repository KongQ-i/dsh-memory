/**
 * 发行包自检。
 *
 * 这个 tarball 是**编译产物分发包**，不含 TS 源码与构建工具链；因此 `npm run check`
 * 不再假设本机装了 TypeScript 或宿主的 @deepseek-ai/* peer 包。这里用纯 Node 校验：
 *   - 每个 dist/*.js 都有同名 .d.ts；
 *   - .d.ts 的导入全部指向包内真实存在的文件（不再引用未随包发布的 .ts 源码）；
 *   - .d.ts 声明的导出与 .js 的实际导出**一一对应**（1.3.7 新增：之前 recall.d.ts
 *     缺 partitionByTags / recallWithPartitions 而自检照样通过，测试却在 import 它们）；
 *   - exports 映射的目标文件存在；
 *   - 除依赖可选 peer 的两个适配器外，所有运行时模块都能被 ESM 导入；
 *   - client.js 语法可解析，且**两份拷贝（client.js 与 lib/client.js）逐字节一致**
 *     （1.3.7 新增：exports["./client"] 指向 lib/client.js，只改根目录那份会让
 *     自检全绿、插件却加载旧前端）；
 *   - package.json 的 version 与仓库里最新 tarball 的文件名一致。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
// 这两个入口需要在宿主里由 @deepseek-ai/dsh-llm 提供 createUserMessage。
const OPTIONAL_PEER_ENTRIES = new Set([
    join(DIST, 'adapters', 'harness.js'),
    join(DIST, 'adapters', 'recall-source.js'),
]);
const problems = [];
const notes = [];
function walk(dir) {
    const out = [];
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) out.push(...walk(path));
        else out.push(path);
    }
    return out;
}
async function checkTypes() {
    const js = walk(DIST).filter(path => path.endsWith('.js'));
    const declarations = walk(DIST).filter(path => path.endsWith('.d.ts'));
    for (const file of js) {
        const sibling = file.replace(/\.js$/, '.d.ts');
        if (!existsSync(sibling)) problems.push(`缺少类型声明: ${sibling.slice(ROOT.length + 1)}`);
    }
    for (const file of declarations) {
        const text = readFileSync(file, 'utf8');
        if (/\.ts['"]/.test(text)) {
            problems.push(`声明仍引用未发布的 TS 源码: ${file.slice(ROOT.length + 1)}`);
            continue;
        }
        for (const match of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
            const target = match[1].replace(/\.js$/, '.d.ts');
            const absolute = resolve(dirname(file), target);
            if (!existsSync(absolute)) {
                problems.push(`声明导入目标不存在: ${file.slice(ROOT.length + 1)} -> ${match[1]}`);
            }
        }
    }
    notes.push(`类型声明：${declarations.length} 个 .d.ts 覆盖 ${js.length} 个 JS 模块`);
}
/** 提取 .d.ts 里声明的导出名。 */
function declaredExports(text) {
    const names = new Set();
    for (const match of text.matchAll(/export\s+declare\s+(?:const|let|var|function|class|abstract\s+class|enum)\s+([A-Za-z_$][\w$]*)/g)) {
        names.add(match[1]);
    }
    for (const match of text.matchAll(/export\s+(?:type|interface)\s+([A-Za-z_$][\w$]*)/g)) {
        names.add(match[1]);
    }
    for (const match of text.matchAll(/export\s*\{([^}]*)\}/g)) {
        for (const part of match[1].split(',')) {
            const name = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
        }
    }
    return names;
}
/** 提取 .js 里实际的导出名（静态扫描，不执行模块）。 */
function runtimeExports(text) {
    const names = new Set();
    for (const match of text.matchAll(/export\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) {
        names.add(match[1]);
    }
    for (const match of text.matchAll(/export\s*\{([^}]*)\}/g)) {
        for (const part of match[1].split(',')) {
            const name = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name);
        }
    }
    return names;
}
function checkExportParity() {
    let mismatched = 0;
    for (const file of walk(DIST).filter(path => path.endsWith('.js'))) {
        const declaration = file.replace(/\.js$/, '.d.ts');
        if (!existsSync(declaration)) continue;
        const declared = declaredExports(readFileSync(declaration, 'utf8'));
        const runtime = runtimeExports(readFileSync(file, 'utf8'));
        // .js 多出来的运行时导出必须都在 .d.ts 里声明，否则 TS 使用方拿不到它。
        const missing = [...runtime].filter(name => !declared.has(name));
        if (missing.length > 0) {
            mismatched += 1;
            problems.push(`声明缺少运行时导出: ${declaration.slice(ROOT.length + 1)} -> ${missing.join(', ')}`);
        }
    }
    notes.push(`导出对齐：${mismatched === 0 ? '所有 .d.ts 都覆盖了对应 .js 的运行时导出' : `${mismatched} 个模块不一致`}`);
}
async function checkArtifacts() {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    for (const [key, entry] of Object.entries(pkg.exports ?? {})) {
        const targets = typeof entry === 'string' ? [entry] : Object.values(entry);
        for (const target of targets) {
            if (typeof target !== 'string' || target.includes('*')) continue;
            if (!existsSync(join(ROOT, target))) problems.push(`exports ${key} 指向不存在的文件: ${target}`);
        }
    }
    for (const file of walk(DIST).filter(path => extname(path) === '.js')) {
        if (OPTIONAL_PEER_ENTRIES.has(file)) continue;
        try {
            await import(pathToFileURL(file).href);
        }
        catch (error) {
            problems.push(`模块无法导入: ${file.slice(ROOT.length + 1)} -> ${error.message}`);
        }
    }
    const clientSource = readFileSync(join(ROOT, 'client.js'), 'utf8');
    try {
        new vm.Script(clientSource, { filename: 'client.js' });
        notes.push('client.js 语法解析通过');
    }
    catch (error) {
        problems.push(`client.js 语法错误: ${error.message}`);
    }
    // exports["./client"] 指向 lib/client.js：两份必须逐字节一致。
    const libCopy = join(ROOT, 'lib', 'client.js');
    if (!existsSync(libCopy)) {
        problems.push('缺少 lib/client.js（exports["./client"] 指向它）');
    }
    else {
        const a = createHash('sha256').update(readFileSync(join(ROOT, 'client.js'))).digest('hex');
        const b = createHash('sha256').update(readFileSync(libCopy)).digest('hex');
        if (a !== b) problems.push('client.js 与 lib/client.js 内容不一致（插件加载的是 lib/client.js）');
        else notes.push('client.js 与 lib/client.js 逐字节一致');
    }
    // locale/*.json 的 ui 段必须覆盖 client.js 里所有 t('...') 用到的键。
    const used = new Set([...clientSource.matchAll(/\bt\('([A-Za-z][A-Za-z0-9]*)'\)/g)].map(match => match[1]));
    for (const name of ['zh', 'en']) {
        const path = join(ROOT, 'locale', `${name}.json`);
        const data = JSON.parse(readFileSync(path, 'utf8'));
        const available = new Set(Object.keys(data.ui ?? {}));
        for (const key of used) {
            if (!available.has(key)) problems.push(`locale/${name}.json 缺少 ui.${key}`);
        }
    }
    notes.push(`locale ui 键覆盖：${used.size} 个面板文案键`);
    notes.push(`exports 映射：${Object.keys(pkg.exports ?? {}).length} 个入口`);
    // package.json 的 version 必须有对应的 tarball，否则「装的是旧包」。
    const tarball = join(ROOT, `${pkg.name}-${pkg.version}.tgz`);
    if (!existsSync(tarball)) problems.push(`缺少与 package.json 版本对应的发行包: ${pkg.name}-${pkg.version}.tgz`);
    else notes.push(`发行包与版本一致：${pkg.name}-${pkg.version}.tgz`);
}
const mode = process.argv[2] ?? '--all';
if (!['--types', '--artifacts', '--all'].includes(mode)) {
    console.error(` FAIL 未知参数: ${mode}（只支持 --types / --artifacts / --all）`);
    process.exit(1);
}
if (mode === '--types' || mode === '--all') {
    await checkTypes();
    checkExportParity();
}
if (mode === '--artifacts' || mode === '--all') await checkArtifacts();
for (const note of notes) console.log(`  ok  ${note}`);
if (problems.length > 0) {
    for (const problem of problems) console.error(` FAIL ${problem}`);
    console.error(`\n自检失败：${problems.length} 项`);
    process.exit(1);
}
console.log('\n自检通过：发行包结构、类型声明、导出一致性与运行时模块均可解析。');
