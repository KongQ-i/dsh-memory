/**
 * 记忆页面内 GitHub 更新提示回归：
 * 内置版本与 package.json 一致；只读公开 Release；有新版时标题旁出现可点击入口；
 * 双语文案覆盖；两份客户端逐字节一致且不含任何自动执行远端代码的路径。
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

test('内置版本与 package.json 同步，两份客户端一致', () => {
  assert.equal(rootSource, libSource);
  const declared = /const PLUGIN_VERSION = '([^']+)';/.exec(rootSource);
  assert.ok(declared, 'PLUGIN_VERSION 必须显式声明');
  assert.equal(declared[1], pkg.version, '升版时 client.js 的 PLUGIN_VERSION 与 package.json 必须同步');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
});

test('更新检查只读公开 Release 的元数据，不携带凭据或记忆内容', () => {
  assert.match(rootSource, /const UPDATE_API_URL = 'https:\/\/api\.github\.com\/repos\/KongQ-i\/dsh-memory\/releases\/latest';/);
  assert.match(rootSource, /const UPDATE_RELEASE_PREFIX = 'https:\/\/github\.com\/KongQ-i\/dsh-memory\/releases\/';/);
  assert.match(rootSource, /fetch\(UPDATE_API_URL, \{\s*method: 'GET',\s*headers: \{ accept: 'application\/vnd\.github\+json' \},\s*credentials: 'omit',\s*cache: 'no-store'/);
  const fetcher = /fetch\(UPDATE_API_URL, \{([\s\S]*?)\}\)\s*\n\s*\.then\(response/.exec(rootSource);
  assert.ok(fetcher, '定位更新检查的 fetch 调用');
  assert.doesNotMatch(fetcher[1], /body\s*:|authorization|cookie|memory_root|entries|SUMMARY|INDEX/i, '更新检查不能发送记忆、路径或认证信息');
  assert.match(rootSource, /payload\.draft === true \|\| payload\.prerelease === true/);
  assert.match(rootSource, /if \(parsed && parsed\.pre\)|if \(!parsed \|\| parsed\.pre\)/);
  assert.match(rootSource, /payload\.html_url\.startsWith\(UPDATE_RELEASE_PREFIX\)/);
  assert.match(rootSource, /compareReleaseVersions\(latest, current \|\| PLUGIN_VERSION\) > 0/);
  assert.match(rootSource, /const UPDATE_CACHE_TTL_MS = 10 \* 60 \* 1000;/);
  assert.match(rootSource, /const UPDATE_TIMEOUT_MS = 8000;/);
});

test('只在持有更新时显示标题旁入口，外链安全且不抛错误提示', () => {
  assert.match(rootSource, /const updateTarget = updateInfo\.phase === 'available'/);
  assert.match(rootSource, /className: 'dmxb-update-pill'/);
  assert.match(rootSource, /href: updateTarget\.releaseUrl, target: '_blank', rel: 'noopener noreferrer'/);
  assert.match(rootSource, /updateAvailable: '发现新版本 \{version\}'/);
  assert.match(rootSource, /setUpdateInfo\(prev => \(\{ \.\.\.prev, phase: 'error', current: PLUGIN_VERSION \}\)\)/);
  assert.equal(typeof zh.updateAvailable, 'string');
  assert.equal(typeof en.updateAvailable, 'string');
  assert.equal(typeof zh.updateReleaseTitle, 'string');
  assert.equal(typeof en.updateReleaseTitle, 'string');
  const used = new Set([...rootSource.matchAll(/\bt\('([A-Za-z][A-Za-z0-9]*)'\)/g)].map(match => match[1]));
  for (const key of used) {
    assert.equal(typeof zh[key], 'string', 'zh 覆盖 ' + key);
    assert.equal(typeof en[key], 'string', 'en 覆盖 ' + key);
  }
});

test('2.5：新版先展示横幅；稍后只记住该版本并收成胶囊，更高版本重新出现', () => {
  assert.match(rootSource, /const updateDismissed = updateTarget !== null && props\.dismissedUpdate === updateTarget\.latest;/);
  assert.match(rootSource, /const updateBannerVisible = updateTarget !== null && !updateDismissed;/);
  assert.match(rootSource, /const updatePillVisible = updateTarget !== null && updateDismissed;/);
  assert.match(rootSource, /className: 'dmxb-update-banner', role: 'status', 'aria-live': 'polite'/);
  assert.match(rootSource, /className: 'dmxb-update-go', href: updateTarget\.releaseUrl/);
  assert.match(rootSource, /onClick: \(\) => \{ if \(props\.onDismissUpdate\) props\.onDismissUpdate\(updateTarget\.latest\); \}/);
  assert.match(rootSource, /const UPDATE_DISMISS_KEY = 'dsh-memory\.update\.dismissed\.v1';/);
  assert.match(rootSource, /writeDismissedUpdate\(key\);\s*setDismissedUpdate\(key\);/);
  assert.match(rootSource, /const \[dismissedUpdate, setDismissedUpdate\] = useState\(readDismissedUpdate\);/);
  assert.match(rootSource, /updatePillVisible\s*\?\s*h\('a', \{\s*key: 'update', className: 'dmxb-update-pill'/);
  assert.match(rootSource, /\.dmxb-update-banner \{/);
  assert.match(rootSource, /\.dmxb-update-go:focus-visible \{ outline: 2px solid var\(--ink\); outline-offset: 2px; \}/);
});

test('2.5：页脚检查状态可重试，有横幅时不重复提示，手动刷新强制检查', () => {
  assert.match(rootSource, /if \(updateBannerVisible \|\| updatePillVisible\) return null;/);
  assert.match(rootSource, /if \(phase === 'checking'\)/);
  assert.match(rootSource, /if \(phase === 'latest'\)/);
  assert.match(rootSource, /if \(phase === 'error'\)/);
  assert.match(rootSource, /className: 'dmxb-foot-update is-checking', role: 'status'/);
  assert.match(rootSource, /className: 'dmxb-foot-update is-error'/);
  assert.match(rootSource, /const refreshPanel = useCallback\(\(\) => \{ load\(\); checkUpdate\(true\); \}, \[load, checkUpdate\]\);/);
  assert.match(rootSource, /onRefresh: refreshPanel,\s*updateInfo,\s*dismissedUpdate,/);
  for (const key of ['updateCheck', 'updateChecking', 'updateLatest', 'updateFailed', 'updateLater', 'updateView']) {
    assert.equal(typeof zh[key], 'string', 'zh.' + key);
    assert.equal(typeof en[key], 'string', 'en.' + key);
    assert.ok(zh[key].length > 0 && en[key].length > 0);
  }
  assert.equal(zh.updateLatest, '已是最新 {version}');
});
