/**
 * 2.9.0 起，记忆插件不再自己检查 GitHub Release 或打开 GitHub 更新链接。
 * 更新统一交给 DSH 原生插件页：插件以固定提交安装，索引列出新版本后可在插件页直接更新。
 * 这组回归锁住“面板不再成为更新出口”，并核对发行元数据与说明仍指向同一条原生更新通道。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const rootSource = readFileSync(new URL('client.js', root), 'utf8');
const libSource = readFileSync(new URL('lib/client.js', root), 'utf8');
const zh = JSON.parse(readFileSync(new URL('locale/zh.json', root), 'utf8')).ui;
const en = JSON.parse(readFileSync(new URL('locale/en.json', root), 'utf8')).ui;
const readme = readFileSync(new URL('README.md', root), 'utf8');

test('发行元数据与两份客户端一致，仓库支持 DSH 原生 Git 索引安装', () => {
  assert.equal(rootSource, libSource);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.repository?.url, 'https://github.com/KongQ-i/dsh-memory.git');
  assert.match(readme, new RegExp(`^# dsh-memory ${pkg.version.replaceAll('.', '\\.')}\\b`, 'm'), 'README 标题与 package.json 版本一致');
});

test('记忆面板不再检查或跳转 GitHub Release，刷新只重读本地面板数据', () => {
  for (const banned of [
    'UPDATE_API_URL', 'UPDATE_RELEASE_PREFIX', 'UPDATE_CACHE_KEY', 'UPDATE_DISMISS_KEY', 'PLUGIN_VERSION',
    'api.github.com', 'github.com/KongQ-i/dsh-memory/releases', 'releases/latest',
    'dmxb-update-banner', 'dmxb-update-pill', 'dmxb-foot-update',
    'updateAvailable', 'updateReleaseTitle', 'updateCheck', 'updateChecking', 'updateLatest', 'updateFailed', 'updateLater', 'updateView',
    'updateLabel', '发现新版',
  ]) {
    assert.equal(rootSource.includes(banned), false, `client.js 不应再包含更新横幅/外链实现：${banned}`);
  }
  assert.match(rootSource, /const refreshPanel = useCallback\(\(\) => \{ load\(\); \}, \[load\]\);/);
  assert.match(rootSource, /const \[query, setQuery\] = useState\(''\);/);
  assert.match(rootSource, /\(\) => \{ saveViewMode\('bento'\); setViewMode\('bento'\); \}/);
  assert.doesNotMatch(rootSource, /setUpdateInfo|checkUpdate\(/);
  const fetches = [...rootSource.matchAll(/\bfetch\(([^,\n)]+)/g)].map(match => match[1].trim());
  assert.ok(fetches.length > 0, '面板仍应读取本地插件路由');
  assert.ok(fetches.every(target => /^(?:[A-Z_]+|url)\b/.test(target)), 'fetch 只应指向本地插件常量或同源路由：' + fetches.join(', '));
});

test('中英文字典不再保留更新横幅文案', () => {
  for (const key of ['updateAvailable', 'updateReleaseTitle', 'updateCheck', 'updateChecking', 'updateLatest', 'updateFailed', 'updateLater', 'updateView']) {
    assert.equal(Object.hasOwn(zh, key), false, 'zh.json 残留 ' + key);
    assert.equal(Object.hasOwn(en, key), false, 'en.json 残留 ' + key);
  }
  assert.equal(zh.label, '记忆');
  assert.equal(en.label, 'Memory');
});

test('安装说明约定：固定完整提交的 Git 副本通过 DSH 插件页一键更新', () => {
  assert.match(readme, /## 在 DSH 中安装与更新/);
  assert.match(readme, /git\+https:\/\/github\.com\/KongQ-i\/dsh-plugin-index\.git/);
  assert.match(readme, /完整(?:的)? 40 位提交/);
  assert.match(readme, /插件页/);
  assert.match(readme, /一键更新|点击.*更新/);
  assert.match(readme, /不(?:再|会).*GitHub/);
  assert.match(readme, /^## 2\.9\.0 /m);
  assert.ok(readme.indexOf('## 2.9.0 ') < readme.indexOf('## 2.8.1 '), '最新版本说明应排在旧版本之前');
});
