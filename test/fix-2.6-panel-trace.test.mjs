/**
 * 2.6.0 调用追踪面板回归：
 * - 纯数据投影、阈值（恰好 3000 正常 / 6000 黄色 / 6001 红色）、筛选、时间范围、分页合并与格式化；
 * - 前端接线：GET 同源 /telemetry?days=&limit=&before=、主动刷新 + 本轮 active 时轻量刷新、无重轮询、无 HTML 注入；
 * - 可访问性：ARIA expanded/controls/pressed、role=region、Esc 焦点返回、告警 role=img 文本 + 图标 + aria-label；
 * - 五主题分类色与告警文字对比度、面板双语词典/语言包/预览 mock 覆盖；
 * - client.js 与 lib/client.js 逐字节一致且语法可解析。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const rootSource = readFileSync(new URL('client.js', root), 'utf8');
const libSource = readFileSync(new URL('lib/client.js', root), 'utf8');
const zhLocale = JSON.parse(readFileSync(new URL('locale/zh.json', root), 'utf8')).ui;
const enLocale = JSON.parse(readFileSync(new URL('locale/en.json', root), 'utf8')).ui;
const previewSource = readFileSync(new URL('preview.html', root), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

/** 把源码里的内置 DICT 字面量取出来执行，确保内置词典和语言包同步。 */
function builtInDict() {
  const start = rootSource.indexOf('const DICT = {');
  const end = rootSource.indexOf('let UI = DICT.zh;');
  assert.ok(start > 0 && end > start, '定位内置 DICT');
  const literal = rootSource.slice(start + 'const DICT = '.length, end).trim().replace(/;\s*$/, '');
  return vm.runInNewContext('(' + literal + ')');
}

/** 提取 <trace-model> 纯函数区块（不依赖 React/DOM），在独立 VM 里测试真实源码。 */
function traceApi() {
  const start = rootSource.indexOf('/* <trace-model> */');
  const end = rootSource.indexOf('/* </trace-model> */');
  assert.ok(start > 0 && end > start, '定位 trace-model 区块');
  const names = [
    'TRACE_KINDS', 'TRACE_KIND_LABELS', 'TRACE_RANGE_DAYS', 'TRACE_PAGE_SIZE', 'TRACE_POLL_MS',
    'traceAlert', 'traceNormalizeCall', 'traceNormalizeTurn', 'normalizeTelemetry', 'traceInRange',
    'traceHasAuto', 'traceHasTools', 'traceDecision', 'traceComposition', 'traceCounts',
    'filterTelemetryTurns', 'sortTelemetryTurns', 'mergeTelemetryTurns', 'formatTokenNumber',
    'formatMsValue', 'traceOffsetMs', 'traceTimeLabel', 'traceClockSeconds', 'normalizeMemoryDetail'
  ];
  const code = rootSource.slice(start, end) + '\n;globalThis.__trace = {' + names.join(', ') + '};';
  const context = { Date, Math, Number, String, Array, Object, Boolean, Set, JSON, RegExp, NaN, Infinity, undefined };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(code, context);
  return context.__trace;
}
const T = traceApi();
const componentSource = (() => {
  const start = rootSource.indexOf('function MemoryTelemetry(props) {');
  const end = rootSource.indexOf('function BentoView(props) {');
  assert.ok(start > 0 && end > start, '定位 MemoryTelemetry');
  return rootSource.slice(start, end);
})();
const alertSource = (() => {
  const start = rootSource.indexOf('function TraceAlertChip(props) {');
  const end = rootSource.indexOf('function MemoryTelemetry(props) {');
  assert.ok(start > 0 && end > start, '定位 TraceAlertChip');
  return rootSource.slice(start, end);
})();
const traceCss = (() => {
  const start = rootSource.indexOf('/* ═══ 调用追踪（2.6.0）');
  const end = rootSource.indexOf('@media (prefers-reduced-motion: reduce)', start);
  assert.ok(start > 0 && end > start, '定位调用追踪样式');
  return rootSource.slice(start, end);
})();

test('前端产物：语法可解析，根目录与 lib/client.js 逐字节一致', () => {
  new vm.Script(rootSource, { filename: 'client.js' });
  assert.equal(rootSource, libSource);
  assert.ok(rootSource.includes("const TELEMETRY_URL = '/plugins/dsh-memory/telemetry';"));
  assert.ok(rootSource.includes("const ENTRY_URL = '/plugins/dsh-memory/entry';"));
  assert.match(rootSource, /h\(MemoryTelemetry, \{ key: 'trace', refreshKey: telemetryTick \}\)/);
  assert.match(rootSource, /const \[telemetryTick, setTelemetryTick\] = useState\(0\);/);
  assert.match(rootSource, /onClick: \(\) => \{ setTelemetryTick\(v => v \+ 1\); if \(props\.onRefresh\) props\.onRefresh\(\); \}/);
  // 2.9.0 起更新交给 DSH 原生插件页；刷新只重读面板数据，不再检查 GitHub Release。
  assert.match(rootSource, /const refreshPanel = useCallback\(\(\) => \{ load\(\); \}, \[load\]\);/);
  assert.match(rootSource, /onRefresh: refreshPanel,/);
  assert.doesNotMatch(rootSource, /updateInfo|dismissedUpdate|UPDATE_API_URL/);
  assert.ok(rootSource.indexOf("h(MemoryTelemetry, { key: 'trace'") < rootSource.indexOf("h('div', { key: 'foot', className: 'dmxb-foot' }") , '调用追踪位于页脚之前');
  assert.match(previewSource, /u\.includes\('\/telemetry'\)/);
});

test('阈值：恰好 3000 正常，>3000 且 <=6000 黄色（含恰好 6000），>6000 红色', () => {
  const th = { warn: 3000, danger: 6000 };
  const cases = [[0, 'none'], [1, 'none'], [2999, 'none'], [3000, 'none'], [3001, 'warn'], [4500, 'warn'], [5999, 'warn'], [6000, 'warn'], [6001, 'danger'], [12000, 'danger']];
  for (const [n, expected] of cases) assert.equal(T.traceAlert(n, th), expected, `tokens=${n}`);
  assert.equal(T.traceAlert(3001, undefined), 'warn', '缺省阈值 3000/6000');
  assert.equal(T.traceAlert(6001, undefined), 'danger');
  assert.equal(T.traceAlert(-100, th), 'none');
  assert.equal(T.traceAlert('3001', th), 'warn', '数字字符串按数值处理');
  // 服务端自定义阈值同样按 >warn / >danger 分档
  assert.equal(T.traceAlert(1000, { warn: 1000, danger: 2000 }), 'none');
  assert.equal(T.traceAlert(1001, { warn: 1000, danger: 2000 }), 'warn');
  assert.equal(T.traceAlert(2001, { warn: 1000, danger: 2000 }), 'danger');
  // danger < warn 的坏数据按 warn 兜底，不产生倒挂
  assert.equal(T.traceAlert(3001, { warn: 3000, danger: 100 }), 'danger', '倒挂阈值按 danger=warn 兜底后 >3000 即红');
  assert.equal(T.traceAlert(6001, { warn: 3000, danger: 100 }), 'danger');
});

test('遥测投影：缺字段兜底、合计与单次取较严告警、未知类型归 other、隐私文本原样保留', () => {
  const raw = {
    ok: true, generatedAt: '2026-12-22T10:00:00.000Z', thresholds: { warn: 3000, danger: 6000 },
    retentionDays: 14, hasMore: true, nextCursor: 'cursor-30',
    summary: { turns: 999, memoryTokens: 1 },
    turns: [
      {
        turnId: 't1', sessionId: 'sess-1', startedAt: '2026-12-22T09:00:00.000Z', endedAt: null, status: 'active',
        queryPreview: '<img src=x onerror="window.__xss=1">', decision: 'injected', trigger: 'mixed',
        totals: { calls: 2, memoryTokens: 3100, returnedCount: 5 }, alert: 'none',
        calls: [
          { callId: 'c1', at: '2026-12-22T09:00:00.050Z', kind: 'auto_recall', memoryTokens: 1500, returnedCount: 3, durationMs: 12.3, hasMore: false, truncated: false, degraded: false, error: null, ids: ['m-1', 'm-2', ''] },
          { callId: 'c2', at: '2026-12-22T09:00:00.200Z', kind: 'tool_read', memoryTokens: 1600, returnedCount: 2, durationMs: 80, hasMore: true, truncated: true, degraded: true, degradedReason: 'vector offline', error: 'E_READ', ids: ['m-3'] }
        ]
      },
      { turnId: 't2', startedAt: '2026-12-22T09:01:00.000Z', status: 'completed', decision: 'zero', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 0, returnedCount: 0, durationMs: 0 }] },
      { turnId: 't3', startedAt: '2026-12-22T09:02:00.000Z', status: 'completed', decision: 'skipped', trigger: 'none', calls: [] },
      { turnId: 't4', startedAt: '2026-12-22T09:03:00.000Z', status: 'completed', decision: 'injected', trigger: 'auto', totals: { memoryTokens: 100 }, calls: [{ kind: 'tool_recall', memoryTokens: 6001, returnedCount: 1, durationMs: 10 }] },
      { turnId: 't5', startedAt: '2026-12-22T09:04:00.000Z', status: 'completed', decision: 'tool_only', trigger: 'tool', calls: [{ kind: 'weird_kind', memoryTokens: 10, returnedCount: 1, durationMs: 2 }, null, 'bad'] },
      { turnId: 't6', startedAt: '2026-12-22T09:05:00.000Z', status: 'completed', decision: 'injected', trigger: 'auto', totals: { memoryTokens: 6000, calls: 0, returnedCount: 0 }, calls: [] },
      { turnId: 't7', startedAt: '2026-12-22T09:06:00.000Z', status: 'completed', decision: 'injected', trigger: 'auto', totals: { memoryTokens: 3000, calls: 0, returnedCount: 0 }, calls: [] },
      { turnId: 't8', startedAt: '2026-12-22T09:07:00.000Z', status: 'weird', decision: 'nonsense', trigger: 'nonsense', calls: 'not-array' }
    ]
  };
  const data = plain(T.normalizeTelemetry(raw));
  assert.equal(data.ok, true);
  assert.equal(data.retentionDays, 14);
  assert.equal(data.hasMore, true);
  assert.equal(data.nextCursor, 'cursor-30');
  assert.deepEqual(data.thresholds, { warn: 3000, danger: 6000 });
  assert.equal(data.turns.length, 8);
  const [t1, t2, t3, t4, t5, t6, t7, t8] = data.turns;
  assert.equal(t1.status, 'active'); assert.equal(t1.endedAt, null);
  assert.equal(t1.queryPreview, '<img src=x onerror="window.__xss=1">', '预览保持纯文本，不转成 HTML');
  assert.equal(t1.memoryTokens, 3100); assert.equal(t1.returnedCount, 5); assert.equal(t1.callCount, 2);
  assert.equal(t1.alert, 'warn', '合计 3100 → 黄');
  assert.equal(t1.calls[0].kind, 'auto_recall'); assert.equal(t1.calls[0].durationMs, 12.3);
  assert.deepEqual(plain(t1.calls[0].ids), ['m-1', 'm-2'], '空 id 过滤');
  assert.equal(t1.calls[1].hasMore, true); assert.equal(t1.calls[1].truncated, true); assert.equal(t1.calls[1].degraded, true);
  assert.equal(t1.calls[1].degradedReason, 'vector offline'); assert.equal(t1.calls[1].error, 'E_READ');
  assert.equal(t1.calls[0].alert, 'none'); assert.equal(t1.calls[1].alert, 'none');
  assert.equal(t2.memoryTokens, 0); assert.equal(t2.callCount, 1); assert.equal(t2.alert, 'none');
  assert.equal(T.traceDecision(t2), 'zero'); assert.equal(T.traceHasAuto(t2), true); assert.equal(T.traceHasTools(t2), false);
  assert.equal(T.traceDecision(t3), 'none', 'skipped + trigger none + 无调用 → 未触发');
  assert.equal(T.traceHasAuto(t3), false); assert.equal(T.traceHasTools(t3), false);
  assert.equal(t4.alert, 'danger', '合计仅 100 但单次调用 6001 → 本轮仍为红');
  assert.equal(t4.calls[0].alert, 'danger');
  assert.equal(t4.memoryTokens, 100, '合计以服务端 totals 为准');
  assert.equal(t5.calls.length, 1); assert.equal(t5.calls[0].kind, 'other'); assert.equal(t5.calls[0].alert, 'none');
  const comp = plain(T.traceComposition(t5));
  assert.equal(comp.find(c => c.kind === 'other').calls, 1); assert.equal(comp.find(c => c.kind === 'other').tokens, 10);
  assert.equal(comp.length, 6, '五类 + other 固定构成');
  assert.equal(t6.alert, 'warn', '恰好 6000 → 黄'); assert.equal(t7.alert, 'none', '恰好 3000 → 正常');
  assert.equal(t8.status, 'unknown'); assert.equal(t8.trigger, 'none'); assert.equal(t8.decision, ''); assert.equal(t8.callCount, 0);
  assert.equal(T.traceDecision(t8), 'none');
  // 缺省 decision 的推导
  assert.equal(T.traceDecision({ calls: [{ kind: 'tool_recall', memoryTokens: 10 }], trigger: 'tool' }), 'tool_only');
  assert.equal(T.traceDecision({ calls: [{ kind: 'auto_recall', memoryTokens: 0, returnedCount: 0 }], trigger: 'auto', memoryTokens: 0, returnedCount: 0 }), 'zero');
  assert.equal(T.traceDecision({ calls: [{ kind: 'auto_recall', memoryTokens: 100, returnedCount: 1 }], trigger: 'auto', memoryTokens: 100, returnedCount: 1 }), 'injected');
  assert.equal(T.traceDecision({ decision: 'skipped', trigger: 'auto', calls: [] }), 'skipped');
  // 非对象 / 拒绝态 / 坏阈值
  assert.equal(T.normalizeTelemetry(null).ok, false);
  assert.equal(T.normalizeTelemetry([]).ok, false);
  const refused = plain(T.normalizeTelemetry({ ok: false, problem: 'offline', turns: [{ turnId: 'x' }] }));
  assert.equal(refused.ok, false); assert.equal(refused.problem, 'offline'); assert.equal(refused.turns.length, 0);
  const tolerant = plain(T.normalizeTelemetry({ turns: [{ turnId: 'only' }], thresholds: { warn: 5000, danger: 1000 }, retentionDays: -3, nextCursor: 42 }));
  assert.equal(tolerant.ok, true); assert.deepEqual(tolerant.thresholds, { warn: 5000, danger: 5000 }); assert.equal(tolerant.retentionDays, 30); assert.equal(tolerant.nextCursor, null);
});

test('筛选与时间范围：今天 / 近 7 天 / 近 30 天、全部 / 自动联想 / 按需工具 / 超阈值、数量与列表同步', () => {
  const now = new Date(2026, 11, 22, 18, 0, 0).getTime();
  const local = (m, d, h, mi = 0) => new Date(2026, m, d, h, mi, 0).toISOString();
  const raw = {
    ok: true, turns: [
      { turnId: 'today-ok', startedAt: local(11, 22, 0, 1), decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 100, returnedCount: 1 }] },
      { turnId: 'today-zero', startedAt: local(11, 22, 9), decision: 'zero', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 0, returnedCount: 0 }] },
      { turnId: 'today-tool', startedAt: local(11, 22, 10), decision: 'tool_only', trigger: 'tool', calls: [{ kind: 'tool_recall', memoryTokens: 3100, returnedCount: 2 }] },
      { turnId: 'today-none', startedAt: local(11, 22, 11), decision: 'skipped', trigger: 'none', calls: [] },
      { turnId: 'today-skip', startedAt: local(11, 22, 12), decision: 'skipped', trigger: 'auto', calls: [] },
      { turnId: 'today-warn', startedAt: local(11, 22, 12, 30), decision: 'injected', trigger: 'mixed', calls: [{ kind: 'auto_recall', memoryTokens: 3001, returnedCount: 1 }] },
      { turnId: 'today-danger', startedAt: local(11, 22, 13), decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 6001, returnedCount: 1 }] },
      { turnId: 'six-days', startedAt: local(11, 16, 12), decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 200, returnedCount: 1 }] },
      { turnId: 'exact-7d-boundary', startedAt: new Date(now - 7 * 86400000).toISOString(), decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 250, returnedCount: 1 }] },
      { turnId: 'eight-days', startedAt: new Date(now - 8 * 86400000).toISOString(), decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 260, returnedCount: 1 }] },
      { turnId: 'twenty-nine-days', startedAt: new Date(now - 29 * 86400000).toISOString(), decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 270, returnedCount: 1 }] },
      { turnId: 'thirty-one-days', startedAt: new Date(now - 31 * 86400000).toISOString(), decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 280, returnedCount: 1 }] },
      { turnId: 'bad-time', startedAt: 'not-a-date', decision: 'injected', trigger: 'auto', calls: [{ kind: 'auto_recall', memoryTokens: 5, returnedCount: 1 }] }
    ]
  };
  const turns = plain(T.normalizeTelemetry(raw)).turns;
  const ids = (range, kind) => plain(T.filterTelemetryTurns(turns, range, kind, now)).map(t => t.turnId);
  // 时间无效的轮次不静默丢弃，归入全部时间范围
  assert.deepEqual(plain(T.traceCounts(turns, 'today', now)), { all: 8, auto: 6, tools: 1, over: 3 });
  assert.deepEqual(plain(T.traceCounts(turns, '7d', now)), { all: 10, auto: 8, tools: 1, over: 3 });
  assert.deepEqual(plain(T.traceCounts(turns, '30d', now)), { all: 12, auto: 10, tools: 1, over: 3 });
  assert.deepEqual(ids('30d', 'all'), ['today-ok', 'today-zero', 'today-tool', 'today-none', 'today-skip', 'today-warn', 'today-danger', 'six-days', 'exact-7d-boundary', 'eight-days', 'twenty-nine-days', 'bad-time']);
  assert.deepEqual(ids('30d', 'auto'), ['today-ok', 'today-zero', 'today-skip', 'today-warn', 'today-danger', 'six-days', 'exact-7d-boundary', 'eight-days', 'twenty-nine-days', 'bad-time']);
  assert.deepEqual(ids('30d', 'tools'), ['today-tool']);
  assert.deepEqual(ids('30d', 'over'), ['today-tool', 'today-warn', 'today-danger']);
  assert.deepEqual(ids('today', 'all'), ['today-ok', 'today-zero', 'today-tool', 'today-none', 'today-skip', 'today-warn', 'today-danger', 'bad-time']);
  assert.ok(!ids('today', 'all').includes('six-days'));
  assert.ok(!ids('7d', 'all').includes('eight-days'));
  assert.ok(!ids('30d', 'all').includes('thirty-one-days'));
  assert.ok(ids('7d', 'all').includes('exact-7d-boundary'), '恰好 7×24h 边界包含');
  // 纯承接/零注入轮次保留在「自动联想」里；triger none 未触发不进任何类型筛选
  assert.ok(ids('30d', 'auto').includes('today-zero'));
  assert.ok(!ids('30d', 'auto').includes('today-none'));
  assert.ok(!ids('30d', 'tools').includes('today-zero'));
  // 倒序：最新在前，无效时间在最后且保持原相对顺序
  const sorted = plain(T.sortTelemetryTurns(turns)).map(t => t.turnId);
  assert.equal(sorted[0], 'today-danger'); assert.equal(sorted[1], 'today-warn'); assert.equal(sorted[6], 'today-ok');
  assert.equal(sorted[10], 'twenty-nine-days'); assert.equal(sorted[12], 'bad-time');
});

test('分页合并与格式化：fresh 覆盖旧项、按范围过滤旧页、token/ms/偏移/时间格式正确', () => {
  const now = new Date(2026, 11, 22, 18, 0, 0).getTime();
  const at = (day, hour) => new Date(2026, 11, day, hour, 0, 0).toISOString();
  const fresh = [{ turnId: 'b', startedAt: at(22, 12), memoryTokens: 999 }, { turnId: 'a', startedAt: at(22, 13), memoryTokens: 20 }];
  const old = [{ turnId: 'b', startedAt: at(22, 12), memoryTokens: 1 }, { turnId: 'c', startedAt: new Date(2026, 11, 14, 11).toISOString(), memoryTokens: 30 }, { turnId: 'old', startedAt: new Date(2026, 9, 1, 11).toISOString(), memoryTokens: 40 }];
  const merged = plain(T.mergeTelemetryTurns(fresh, old, '30d', now));
  assert.deepEqual(merged.map(t => t.turnId), ['a', 'b', 'c']);
  assert.equal(merged.find(t => t.turnId === 'b').memoryTokens, 999, 'fresh 数据覆盖旧页同 turnId');
  const in7d = plain(T.mergeTelemetryTurns(fresh, old, '7d', now));
  assert.deepEqual(in7d.map(t => t.turnId), ['a', 'b'], '超出时间范围的旧页被过滤');
  assert.equal(T.formatTokenNumber(0), '0');
  assert.equal(T.formatTokenNumber(999), '999');
  assert.equal(T.formatTokenNumber(3000), '3,000');
  assert.equal(T.formatTokenNumber(1234567), '1,234,567');
  assert.equal(T.formatTokenNumber(-5), '0');
  assert.equal(T.formatMsValue(0), '0');
  assert.equal(T.formatMsValue(12), '12');
  assert.equal(T.formatMsValue(12.3), '12.3');
  assert.equal(T.formatMsValue(12.34), '12.3');
  assert.equal(T.formatMsValue(1234.5), '1,235');
  assert.equal(T.formatMsValue(null), '—');
  assert.equal(T.formatMsValue(-1), '—');
  assert.equal(T.formatMsValue(undefined), '—');
  assert.equal(T.traceOffsetMs(at(22, 13), at(22, 13)), 0);
  assert.equal(T.traceOffsetMs(new Date(2026, 11, 22, 13, 0, 0, 120).toISOString(), at(22, 13)), 120);
  assert.equal(T.traceOffsetMs(at(22, 12), at(22, 13)), null, '负偏移不显示');
  assert.equal(T.traceOffsetMs('bad', at(22, 13)), null);
  assert.equal(T.traceTimeLabel(at(22, 9), now), '09:00');
  assert.equal(T.traceTimeLabel(at(20, 9), now), '12/20 09:00');
  assert.equal(T.traceTimeLabel(new Date(2025, 0, 2, 3, 4, 0).toISOString(), now), '2025/01/02 03:04');
  assert.equal(T.traceTimeLabel('bad', now), '—');
  assert.equal(T.traceClockSeconds(new Date(2026, 11, 22, 9, 4, 5).toISOString()), '09:04:05');
  assert.equal(T.traceClockSeconds('bad'), '');
});

test('关联记忆详情投影：完整内容保留、坏形状拒绝、HTML 只作为文本', () => {
  const raw = {
    ok: true,
    entry: {
      id: 'm-view0000001', topic: '关联记忆详情', summary: '摘要', value: '正文 <img src=x onerror="window.__xss=1">',
      reason: '理由 <b>仅文本</b>', tags: ['面板', '追踪', 7, ''], eventAt: '', observedAt: '2026-12-22T08:00:00.000Z', updatedAt: '2026-12-22T08:00:00.000Z'
    }
  };
  const entry = plain(T.normalizeMemoryDetail(raw));
  assert.equal(entry.id, 'm-view0000001');
  assert.equal(entry.topic, '关联记忆详情');
  assert.equal(entry.value, raw.entry.value, '正文完整保留，不截断不改写');
  assert.equal(entry.reason, raw.entry.reason);
  assert.deepEqual(entry.tags, ['面板', '追踪'], '坏标签被过滤');
  assert.equal(entry.summary, '摘要');
  assert.equal(entry.updatedAt, raw.entry.updatedAt);
  for (const bad of [
    null, [], 'text', { ok: false, entry: raw.entry }, { ok: true }, { ok: true, entry: null },
    { ok: true, entry: { id: 'm-1' } }, { ok: true, entry: { id: 'm-1', value: '' } },
    { ok: true, entry: { id: '', value: '正文' } }, { ok: true, entry: { id: 'm-1', value: 42 } }
  ]) assert.equal(T.normalizeMemoryDetail(bad), null);
  const minimal = plain(T.normalizeMemoryDetail({ ok: true, entry: { id: 'm-2', value: '正文' } }));
  assert.deepEqual(minimal, {
    id: 'm-2', topic: '', summary: '', value: '正文', reason: '', tags: [], eventAt: '', observedAt: '', updatedAt: ''
  });
});

test('接线：只读同源 GET、分页 / 刷新 / 本轮 active 时轻量刷新、不做常驻轮询', () => {
  assert.match(componentSource, /const url = TELEMETRY_URL \+ '\?days=' \+ encodeURIComponent\(String\(days\)\) \+ '&limit=' \+ encodeURIComponent\(String\(TRACE_PAGE_SIZE\)\);/);
  assert.match(componentSource, /'&before=' \+ encodeURIComponent\(before\)/);
  assert.match(componentSource, /method: 'GET'/);
  assert.match(componentSource, /credentials: 'same-origin'/);
  assert.match(componentSource, /cache: 'no-store'/);
  assert.doesNotMatch(componentSource, /method:\s*'POST'|body\s*:/, '遥测只读 GET，不发送请求体');
  assert.match(componentSource, /function MemoryTelemetry\(props\)/);
  assert.match(rootSource, /const TRACE_PAGE_SIZE = 30;/);
  assert.match(rootSource, /const TRACE_POLL_MS = 8000;/);
  assert.doesNotMatch(componentSource, /setInterval\(/, '调用追踪不常驻轮询');
  assert.match(componentSource, /const hasActive = !!\(payload && status === 'ready' && payload\.turns\.some\(turn => turn\.status === 'active'\)\);/);
  assert.match(componentSource, /document\.visibilityState !== 'hidden'\) setAutoTick/);
  assert.match(componentSource, /return \(\) => clearTimeout\(timer\);/);
  assert.match(componentSource, /document\.addEventListener\('visibilitychange', onVisibility\)/);
  assert.match(componentSource, /\}, \[range, refreshKey, localKey, autoTick\]\);/);
  assert.match(componentSource, /const loadMore = \(\) => \{/);
  assert.match(componentSource, /moreBusyRef/);
  // 2.7.0：点编号按需 GET /entry?id=，不把完整正文塞进批量 status/telemetry；失败可重试、关闭/换筛选可中止旧请求。
  assert.match(componentSource, /fetch\(ENTRY_URL \+ '\?id=' \+ encodeURIComponent\(id\), \{/);
  assert.match(componentSource, /headers: \{ accept: 'application\/json' \},/);
  assert.match(componentSource, /if \(response\.status === 404\) return \{ phase: 'missing', entry: null \};/);
  assert.match(componentSource, /const entry = normalizeMemoryDetail\(raw\);/);
  assert.match(componentSource, /loadMemoryDetail\(current\.id, \{ turnId: current\.turnId, scope: current\.scope, chipKey: current\.chipKey \}\);/);
  assert.match(componentSource, /controller\.abort\(\); \}, TRACE_TIMEOUT_MS\)/);
  assert.match(componentSource, /const closeMemoryDetail = restoreFocus => \{/);
  assert.match(componentSource, /closeMemoryDetail\(false\);/);
});

test('安全：只用文本节点/React 转义渲染预览、错误、id，无 HTML 注入面', () => {
  assert.doesNotMatch(componentSource, /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/);
  assert.doesNotMatch(rootSource, /dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML/);
  // 预览/错误/id 均作为 h(...) 的文本子节点或属性值
  assert.match(componentSource, /className: 'dmxb-tr-query' \+ \(preview \? '' : ' is-state'\), title: preview \|\| undefined \}, preview \|\| decisionText\)/);
  assert.match(componentSource, /h\('span', \{ key: 't' \}, call\.error\)/);
  assert.match(componentSource, /className: 'dmxb-tr-id', title: chipLabel,\s*'aria-label': chipLabel, 'aria-expanded': active \? 'true' : 'false'/);
  assert.match(componentSource, /h\('p', \{ key: 'value', className: 'dmxb-tr-mem-value' \}, entry\.value\)/);
  assert.match(componentSource, /h\('span', \{ key: 'v', className: 'dmxb-tr-mem-reason-v' \}, entry\.reason\)/);
  assert.match(componentSource, /h\('span', \{ key: 'tag-' \+ i, className: 'dmxb-tr-mem-tag' \}, '#' \+ tag\)/);
  assert.match(componentSource, /h\('span', \{ key: 'reason', className: 'dmxb-tr-note' \}, call\.degradedReason\)/);
  // 未见任何把服务端 problem 原文直接当 HTML 或 innerHTML 的路径
  assert.doesNotMatch(componentSource, /\.problem\b/);
});

test('可访问性与交互：ARIA 展开/折叠、键盘 Enter/Space/Esc、焦点返回、图表键盘读数和固定图例', () => {
  assert.match(componentSource, /'aria-expanded': open \? 'true' : 'false'/);
  assert.match(componentSource, /'aria-controls': detailId/);
  assert.match(componentSource, /role: 'region'/);
  assert.match(componentSource, /hidden: !open/);
  assert.match(componentSource, /'aria-label': t\('trDetailTitle'\)/);
  assert.equal((componentSource.match(/event\.key === 'Escape' && open/g) || []).length, 2, '行与明细都处理 Esc');
  assert.match(componentSource, /const collapseTurn = turnId => \{[\s\S]*?node\.focus\(\{ preventScroll: true \}\)/);
  assert.match(componentSource, /'aria-pressed': pinned \? 'true' : 'false'/);
  assert.match(componentSource, /'aria-label': barAria\(turn\)/);
  assert.match(componentSource, /event\.key !== 'ArrowLeft' && event\.key !== 'ArrowRight' && event\.key !== 'Home' && event\.key !== 'End'/);
  assert.match(componentSource, /else if \(event\.key === 'Home'\) next = 0;/); assert.match(componentSource, /else next = all\.length - 1;/);
  assert.match(componentSource, /onFocus: \(\) => setFocusId\(turn\.turnId\)/);
  assert.match(componentSource, /onMouseEnter: \(\) => setHoverId\(turn\.turnId\)/);
  assert.match(componentSource, /onClick: \(\) => setPinnedId\(prev => \(prev === turn\.turnId \? '' : turn\.turnId\)\)/);
  assert.match(componentSource, /const readoutTurn = visible\.find\(turn => turn\.turnId === hoverId\)\s*\|\| visible\.find\(turn => turn\.turnId === focusId\)\s*\|\| visible\.find\(turn => turn\.turnId === pinnedId\)\s*\|\| visible\[0\]/);
  assert.match(componentSource, /className: 'dmxb-tr-readout'/);
  assert.match(componentSource, /TRACE_KINDS\.map\(kindKey => h\('span', \{ key: kindKey, className: 'dmxb-tr-legitem', role: 'listitem' \}/);
  assert.match(componentSource, /role: 'group', 'aria-label': t\('trRangeLabel'\)/);
  assert.match(componentSource, /role: 'group', 'aria-label': t\('trFilterLabel'\)/);
  assert.match(componentSource, /role: 'status', 'aria-live': 'polite'/);
  assert.match(componentSource, /className: 'dmxb-tr-state is-error', role: 'alert'/);
  assert.match(componentSource, /className: 'dmxb-tr-inlineerr', role: 'alert'/);
  assert.match(componentSource, /className: 'dmxb-tr-moreerr', role: 'alert'/);
  assert.match(componentSource, /'aria-busy': busy \? 'true' : 'false'/);
  assert.match(componentSource, /'aria-busy': loadingMore \? 'true' : 'false'/);
  // 2.7.0：关联记忆编号是原生 button；展开/收起带 aria-expanded/controls，Esc 关闭并把焦点还给原编号。
  assert.match(componentSource, /key: 'id-' \+ i, type: 'button', className: 'dmxb-tr-id', title: chipLabel/);
  assert.match(componentSource, /\.\.\.\(active \? \{ 'aria-controls': detailDomId \} : \{\}\),/);
  assert.match(componentSource, /key: 'memory', id: detailId, className: 'dmxb-tr-mem', role: 'region',/);
  assert.match(componentSource, /'aria-label': t\('trMemoryRegionAria'\)\.replace\('\{id\}', detail\.id\)/);
  assert.match(componentSource, /if \(event\.key !== 'Escape' \|\| !memoryDetailRef\.current \|\| memoryDetailRef\.current\.scope !== callScope\) return;/);
  assert.match(componentSource, /chip\.focus\(\{ preventScroll: true \}\)/);
  assert.match(componentSource, /role: detail\.phase === 'error' \? 'alert' : 'status'/);
  assert.match(componentSource, /detail\.phase === 'missing' \? t\('trMemoryMissing'\) : t\('trMemoryFailed'\)/);
  // 告警：图标 + 文字 + role=img/aria-label 三重表达
  assert.match(alertSource, /className: 'dmxb-tr-chip dmxb-tr-alert', 'data-alert': alert, role: 'img', 'aria-label': aria, title: aria/);
  assert.match(alertSource, /alert === 'danger' \? 'trAlertAriaDanger' : alert === 'warn' \? 'trAlertAriaWarn' : 'trAlertAriaNone'/);
  assert.match(alertSource, /h\('span', \{ key: 't', 'aria-hidden': true \}, label\)/);
  assert.match(componentSource, /className: 'dmxb-tr-bar' \+ \(pinned \? ' is-pinned' : ''\)/);
  // 样式：焦点可见、reduced motion 沿用全局规则、容器查询断点
  assert.match(traceCss, /\.dmxb-tr-row:focus-visible \{ outline: 2px solid var\(--ink\); outline-offset: -2px;/);
  assert.match(traceCss, /\.dmxb-tr-id:hover \{/);
  assert.match(traceCss, /\.dmxb-tr-id:focus-visible \{ outline: 2px solid var\(--ink\); outline-offset: 2px; \}/);
  assert.match(traceCss, /\.dmxb-tr-id\[aria-expanded="true"\] \{/);
  assert.match(traceCss, /\.dmxb-tr-mem \{[\s\S]*?border-left: 3px solid var\(--tr-kc, var\(--ink\)\);/);
  assert.match(traceCss, /\.dmxb-tr-mem-value \{[\s\S]*?white-space: pre-wrap; overflow-wrap: anywhere;/);
  assert.match(traceCss, /\.dmxb-tr-mem-close:focus-visible \{/);
  assert.match(traceCss, /\.dmxb-tr-bar:focus-visible \{ outline: 2px solid var\(--ink\); outline-offset: -2px; \}/);
  assert.match(traceCss, /\.dmxb-tr-segbtn:focus-visible, \.dmxb-tr-chipbtn:focus-visible/);
  assert.match(traceCss, /@container dmxb-trace \(max-width: 620px\)/);
  assert.match(traceCss, /@container dmxb-trace \(max-width: 600px\)/);
  assert.match(traceCss, /@container dmxb-trace \(max-width: 380px\)/);
  assert.match(traceCss, /@container dmxb-trace \(max-width: 600px\) \{[\s\S]*?\.dmxb-tr-row \{ grid-template-columns: minmax\(0, 1fr\) auto;/);
  assert.match(traceCss, /\.dmxb-tr-item\.is-open \.dmxb-tr-chev \{ transform: rotate\(90deg\); \}/);
  // 视觉主题来自 .dmxb 变量，不照搬 dsh-context 的全局 --color-* / --dsw-alias-* 变量
  assert.doesNotMatch(traceCss.replace(/\/\*[\s\S]*?\*\//g, ''), /--color-|--dsw-alias|--lc-|var\(--color/);
  assert.match(traceCss, /\.dmxb-trace \{[\s\S]*?background: color-mix\(in srgb, var\(--card\) 86%, transparent\);/);
  assert.match(traceCss, /\.dmxb\[data-theme="linear"\] \{[\s\S]*?--tr-auto:/);
  assert.match(traceCss, /\.dmxb\[data-theme="vercel"\] \{[\s\S]*?--tr-auto:/);
  assert.match(traceCss, /\.dmxb\[data-theme="raycast"\] \{[\s\S]*?--tr-auto:/);
  assert.match(traceCss, /\.dmxb\[data-theme="sentry"\] \{[\s\S]*?--tr-auto:/);
});

test('文案：新增 69 个 tr* 键在内置 zh/en 词典与语言包各有非空值，占位符一致', () => {
  const dict = builtInDict();
  const trKeys = Object.keys(dict.zh).filter(key => key.startsWith('tr'));
  assert.equal(trKeys.length, 69);
  for (const key of trKeys) {
    assert.equal(typeof dict.zh[key], 'string', 'DICT.zh.' + key); assert.ok(dict.zh[key].length > 0, 'DICT.zh.' + key + ' 非空');
    assert.equal(typeof dict.en[key], 'string', 'DICT.en.' + key); assert.ok(dict.en[key].length > 0, 'DICT.en.' + key + ' 非空');
    assert.equal(typeof zhLocale[key], 'string', 'zh.json.' + key); assert.equal(zhLocale[key], dict.zh[key], 'zh.json 与内置词典一致: ' + key);
    assert.equal(typeof enLocale[key], 'string', 'en.json.' + key); assert.equal(enLocale[key], dict.en[key], 'en.json 与内置词典一致: ' + key);
    const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(',');
    assert.equal(placeholders(dict.zh[key]), placeholders(dict.en[key]), '占位符一致: ' + key);
  }
  // 整个客户端里所有 t('...') 的键都被两套语言覆盖
  const used = new Set([...rootSource.matchAll(/\bt\('([A-Za-z][A-Za-z0-9]*)'\)/g)].map(m => m[1]));
  for (const key of used) {
    assert.equal(typeof dict.zh[key], 'string', 'DICT.zh 覆盖 ' + key);
    assert.equal(typeof dict.en[key], 'string', 'DICT.en 覆盖 ' + key);
    assert.equal(typeof zhLocale[key], 'string', 'zh.json 覆盖 ' + key);
    assert.equal(typeof enLocale[key], 'string', 'en.json 覆盖 ' + key);
  }
  // 关键阈值与状态文案
  assert.equal(dict.zh.trDecZero, '0 · 未注入');
  assert.equal(dict.zh.trDecNone, '未触发');
  assert.equal(dict.zh.trDecSkipped, '已跳过');
  assert.equal(dict.zh.trAlertNone, '正常');
  assert.equal(dict.zh.trAlertOver, '超过 {n}');
  assert.equal(dict.zh.trBarAria, '{time}，{tokens} Token，{alert}，{decision}。{parts}');
  assert.equal(dict.en.trTitle, 'Call trace');
  assert.equal(dict.en.trDecZero, '0 · not injected');
  assert.equal(dict.en.trKpiTokens, 'Memory tokens (estimated)');
  assert.equal(dict.zh.trKpiTokens, '记忆 Token 合计（估算）');
});

/* ── 五主题配色对比度（直接解析源码中的 CSS 变量；与浏览器实测互相印证） ── */
function parseColor(str) {
  const s = String(str).trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return { r: parseInt(m[1][0] + m[1][0], 16), g: parseInt(m[1][1] + m[1][1], 16), b: parseInt(m[1][2] + m[1][2], 16), a: 1 };
  m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16), a: 1 };
  m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  throw new Error('unsupported color in test: ' + s);
}
const blend = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
const luminance = c => [c.r, c.g, c.b].map(v => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const la = luminance(a), lb = luminance(b); return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05); };
function blockAt(source, pos) {
  const open = source.lastIndexOf('{', pos);
  const close = source.indexOf('}', pos);
  assert.ok(open >= 0 && close > open, '定位样式块');
  return source.slice(open + 1, close);
}
function varsOf(block) {
  const out = {};
  for (const m of block.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out['--' + m[1]] = m[2].trim();
  return out;
}
function paletteBlock(selector) {
  let from = 0;
  while (true) {
    const idx = rootSource.indexOf(selector, from);
    if (idx < 0) break;
    const block = blockAt(rootSource, rootSource.indexOf('{', idx) + 1);
    if (block.includes('--tr-auto')) return varsOf(block);
    from = idx + selector.length;
  }
  throw new Error('missing palette block ' + selector);
}
function surfaceBlock(theme) {
  if (theme === 'paper') {
    const anchor = rootSource.indexOf('--card: #ffffff;');
    assert.ok(anchor > 0, 'paper surface variables');
    return varsOf(blockAt(rootSource, anchor));
  }
  const selector = `.dmxb[data-theme="${theme}"] {`;
  let from = 0;
  while (true) {
    const idx = rootSource.indexOf(selector, from);
    if (idx < 0) break;
    const block = varsOf(blockAt(rootSource, idx + selector.length));
    if (block['--card']) return block;
    from = idx + selector.length;
  }
  throw new Error('missing surface block for ' + theme);
}
const hslHue = c => {
  const r = c.r / 255, g = c.g / 255, b = c.b / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mx === mn) return 0;
  const d = mx - mn;
  let h = mx === r ? ((g - b) / d + (g < b ? 6 : 0)) : mx === g ? ((b - r) / d + 2) : ((r - g) / d + 4);
  return h * 60;
};

test('五主题：五类调用色对 trace 卡片底对比 ≥4.5 且色相相互区分；warn/danger 文字对告警底对比 ≥4.5', () => {
  const basePalette = paletteBlock('.dmxb {');
  const kinds = ['--tr-auto', '--tr-recall', '--tr-read', '--tr-ack', '--tr-logs'];
  const report = [];
  for (const theme of ['paper', 'linear', 'vercel', 'raycast', 'sentry']) {
    const palette = theme === 'paper' ? basePalette : { ...basePalette, ...paletteBlock(`.dmxb[data-theme="${theme}"] {`) };
    const surface = surfaceBlock(theme);
    assert.ok(surface['--card'] && surface['--paper'], theme + ' 需要 --card/--paper');
    const traceBg = blend({ ...parseColor(surface['--card']), a: 0.86 }, parseColor(surface['--paper']));
    const ratios = {};
    for (const name of [...kinds, '--tr-other']) {
      assert.ok(palette[name], theme + ' 缺少 ' + name);
      const ratio = contrast(parseColor(palette[name]), traceBg);
      ratios[name] = Number(ratio.toFixed(2));
      assert.ok(ratio >= 4.5, `${theme} ${name} 对比 ${ratio.toFixed(2)} < 4.5`);
    }
    // 五类固定色相两两至少相隔 20°
    const hues = kinds.map(name => hslHue(parseColor(palette[name])));
    let minHue = 360;
    for (let i = 0; i < hues.length; i++) for (let j = i + 1; j < hues.length; j++) {
      let d = Math.abs(hues[i] - hues[j]); d = Math.min(d, 360 - d); minHue = Math.min(minHue, d);
    }
    assert.ok(minHue >= 20, `${theme} 相邻分类色相过近: ${minHue.toFixed(1)}°`);
    // 告警：文字色（--warn-ink/--danger-ink）压在 --warn-soft/--danger-soft 上（半透明先叠到 trace 底）
    for (const [fg, bg] of [['--warn-ink', '--warn-soft'], ['--danger-ink', '--danger-soft']]) {
      for (const name of [fg, bg]) assert.ok(surface[name], `${theme} 缺少 ${name}`);
      const bgOver = blend(parseColor(surface[bg]), traceBg);
      const ratio = contrast(parseColor(surface[fg]), bgOver);
      assert.ok(ratio >= 4.5, `${theme} ${fg} on ${bg} 对比 ${ratio.toFixed(2)} < 4.5`);
      ratios[fg] = Number(ratio.toFixed(2));
    }
    report.push({ theme, ratios, minHue: Math.round(minHue) });
    assert.ok(surface['--ink'] && surface['--ink-dim'], theme + ' 需要 --ink/--ink-dim');
  }
  assert.equal(report.length, 5);
});
