/**
 * 声明文件导入后缀修正。
 *
 * 源码里相对导入写 `.ts`（配合 rewriteRelativeImportExtensions），但 tsc 5.9 只在
 * JS 发射时把 `.ts` 改回 `.js`，`.d.ts` 里仍留着 `.ts`。发出去的包里只有 `.js`/`.d.ts`，
 * 所以声明中的 `.ts` 会在使用方解析失败，也过不了 scripts/verify.mjs 的导入检查。
 *
 * 用法：node scripts/fix-declaration-imports.mjs [dist 目录，默认 ./dist]
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(ROOT, process.argv[2] ?? 'dist');

const walk = (dir) => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : [path];
});

let changed = 0;
for (const file of walk(target)) {
  if (!file.endsWith('.d.ts')) continue;
  const before = readFileSync(file, 'utf8');
  const after = before.replace(/(from\s+['"])(\.[^'"]*?)\.ts(['"])/g, '$1$2.js$3');
  if (after !== before) {
    writeFileSync(file, after);
    changed += 1;
  }
}
console.log(`fix-declaration-imports: ${changed} file(s) updated in ${target}`);
