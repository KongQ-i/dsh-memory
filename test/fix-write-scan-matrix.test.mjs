/**
 * M6 敏感规则统一回归（fix-write-scan-matrix）。
 *
 * 写入侧 assertClean（DEFAULT_RULES）、导入侧 containsSecret 与提取侧 filterCandidates
 * （SENSITIVE_PATTERNS）必须用同一组规则：提取放行的内容写入侧不得拒绝，提取丢弃的写入侧也必须拒绝；
 * 正常提到 token/密码/secret/证件的文本两边都不能误杀。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { filterCandidates, SENSITIVE_PATTERNS, toRememberCandidate } from '../dist/core/extract-rules.js';
import {
  DEFAULT_RULES, assertClean, containsSecret, scanFields, scanText,
} from '../dist/storage/scan.js';

const LIMITS = { maxCandidates: 50, minSummaryChars: 1, maxSummaryChars: 300 };

function candidate(topic, summary) {
  return { topic, summary, tags: ['测试'], confidence: '高', reason: '矩阵' };
}

/** 每条真实敏感样本：命中并且应被写入侧拒绝；notes 说明覆盖哪条规则。 */
const SECRETS = [
  // 1a. 英文密钥字段名 + 赋值号
  ['英文 password =', 'password = "hunter2..." 这是测试库的', 'assigned-secret'],
  ['英文 api_key: 短值', 'api_key: 8f2c1d9e4b7a3f60', 'assigned-secret'],
  ['英文 access_token =', 'access_token = abcdef1234567890xyz', 'assigned-secret'],
  ['英文 pwd= 非空', '数据库 pwd=abc', 'assigned-secret'],
  ['英文 private_key:', 'private_key: MIIEowIBAAKCAQEA', 'assigned-secret'],
  ['英文 refresh_token =', 'refresh_token = r-123456', 'assigned-secret'],
  ['英文 client_secret =', 'client_secret = s3cr3t', 'assigned-secret'],
  ['英文 apikey =', 'apikey = 0000', 'assigned-secret'],
  ['英文 api key =（空格）', 'api key = whatever', 'assigned-secret'],
  // 1b. 中文密钥字段名 + 是/为/：/:
  ['中文 密码：', '登录后台的密码：abc123，别记进文档', 'cn-assigned-secret'],
  ['中文 口令为', '闸机口令为 open1234', 'cn-assigned-secret'],
  ['中文 密码是', '服务器密码是 Zx9!mQ2p', 'cn-assigned-secret'],
  ['中文 密钥:', '部署密钥: abc', 'cn-assigned-secret'],
  ['中文 凭证是', '系统凭证是 k-01', 'cn-assigned-secret'],
  ['中文 令牌为', '访问令牌为 t-01', 'cn-assigned-secret'],
  // 1c. 任意字段名 + 赋值 + 16 位以上字母数字混排
  ['任意字段 deploy_key', 'deploy_key = 9f2a7c4b1d3e5f60718293a4b5c6d7e8', 'assigned-long-secret'],
  ['任意字段 signingSalt', 'signingSalt: b7Kq2Zr9Tn4Wx1Pc8Lm0', 'assigned-long-secret'],
  ['任意字段带引号', 'MY_TOKEN="Abcdef1234567890xyz"', 'assigned-long-secret'],
  // 2. 已知前缀与形态
  ['sk- 8+', '部署用的 key 是 sk-live-xxxxxxxxxxxxxxxx 别外传', 'openai-key'],
  ['sk- 恰好 8 位', 'sk-abcd1234', 'openai-key'],
  ['sk-ant-', 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'openai-key'],
  ['ghp_ 16+', 'ghp_abcdefghijklmnop 这个已经作废', 'github-token'],
  ['gho_ 16+', 'gho_ABCDEFGHIJKLMNOPQRSTUVWX', 'github-token'],
  ['ghu_ 16+', 'ghu_abcdefghijklmnopqrstuvwx', 'github-token'],
  ['ghs_ 16+', 'ghs_abcdefghijklmnopqrstuvwx', 'github-token'],
  ['xoxb- 8+', 'xoxb-12345678-abcdef', 'slack-token'],
  ['xoxp- 8+', 'xoxp-0123456789', 'slack-token'],
  ['AKIA 12+', 'AKIAIOSFODNN7EXAMPLE 是示例但不该记', 'aws-access-key'],
  ['AIza 16+', 'AIzaSyA1234567890abcdefgh', 'google-api-key'],
  ['JWT 两段', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'jwt'],
  ['PEM 私钥头 RSA', '-----BEGIN RSA PRIVATE KEY----- MIIEow 开头的那份', 'private-key'],
  ['PEM 私钥头 EC', '-----BEGIN EC PRIVATE KEY----- 开头', 'private-key'],
  ['Bearer 长 token', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', 'bearer-token'],
  // 3. PII 号码形态
  ['18 位身份证号', '身份证 11010519491231002X 已经过期', 'cn-id-card'],
  ['18 位纯数字身份证号', '证件号码 110105194912310021 别外传', 'cn-id-card'],
  ['19 位银行卡号', '银行卡 6222021234567890123 别外传', 'bank-card'],
  ['16 位银行卡号', '卡号 6222021234567890 别外传', 'bank-card'],
  ['17 位银行卡号', '卡号 62220212345678901 别外传', 'bank-card'],
  ['18 位银行卡号', '卡号 622202123456789012 别外传', 'cn-id-card'],
];

/** 正常文本：既不应被提取过滤丢弃，也不应被写入侧拒绝。 */
const NORMALS = [
  ['token 计数', '我在用 token 计数做实验，统计上下文长度'],
  ['密码学', '密码学这门课我只看公开课，不碰实战'],
  ['secret 一词', 'secret 这个词我常用来命名变量'],
  ['API key 流程', '这个 API key 的读取流程要记住，只读不写'],
  ['凭证管理', '我习惯把凭证放系统钥匙串'],
  ['身份证照片', '我不把身份证照片放云端，只留本地'],
  ['信用卡账单', '信用卡账单只在手机上看，不用邮件'],
  ['sk-xxx 占位符', '文档里统一用 sk-xxx 表示这里要填密钥'],
  ['sk-learn 库别名', '我习惯把 scikit-learn 简写成 sk-learn 来搜索'],
  ['普通中文记忆', '今天讨论了发布方式与版本号规则'],
  ['普通英文', '发布前记得把版本号里的大版本号升一下'],
  ['日期与版本号', '版本号 2026-11-22T06:00:00.000Z 与 v1.2.3 记一下'],
  ['不含数字的长 hex 之外的值', 'short token: 这是一个很普通的说明文字'],
  ['token 是中文词（非密钥字段）', '会话里的 token 是非常重要的计量单位'],
];

test('M6：提取侧 SENSITIVE_PATTERNS 与写入侧 DEFAULT_RULES 同源（逐条同对象）', () => {
  assert.equal(SENSITIVE_PATTERNS.length, DEFAULT_RULES.length);
  assert.ok(DEFAULT_RULES.length >= 13, `规则数不足：${DEFAULT_RULES.length}`);
  for (let i = 0; i < DEFAULT_RULES.length; i += 1) {
    assert.equal(SENSITIVE_PATTERNS[i], DEFAULT_RULES[i].pattern, `第 ${i} 条规则不是同一个正则对象`);
  }
  const names = DEFAULT_RULES.map(rule => rule.name);
  for (const expected of [
    'private-key', 'aws-access-key', 'github-token', 'openai-key', 'google-api-key', 'slack-token',
    'jwt', 'bearer-token', 'assigned-secret', 'cn-assigned-secret', 'assigned-long-secret', 'cn-id-card', 'bank-card',
  ]) {
    assert.ok(names.includes(expected), `缺少规则 ${expected}`);
  }
});

test('M6 一致性矩阵：每条敏感样本，filterCandidates 丢弃 ≡ assertClean 拒绝 ≡ containsSecret 命中', () => {
  for (const [label, summary, expectedRule] of SECRETS) {
    // 1) 提取侧：整条丢弃
    const kept = filterCandidates([candidate('敏感样本', summary)], LIMITS);
    assert.equal(kept.length, 0, `[${label}] filterCandidates 应丢弃但放行了：${summary}`);
    // 2) 写入侧：拒绝，且报出预期规则之一
    assert.throws(() => assertClean({ value: summary }), /敏感信息/, `[${label}] assertClean 应拒绝：${summary}`);
    // 3) 规则名核对：scanText 应命中预期规则
    const findings = scanText(summary, 'value');
    assert.ok(findings.some(f => f.rule === expectedRule),
      `[${label}] 期望规则 ${expectedRule}，实际命中 [${findings.map(f => f.rule).join(', ')}]`);
    // 4) 导入侧：containsSecret 命中
    assert.equal(containsSecret(summary), true, `[${label}] containsSecret 应命中`);
    // 5) 提取放行的候选转成写入契约后也应能通过 assertClean（若 filter 放行则必须一致）
    if (kept.length > 0) {
      const final = toRememberCandidate(kept[0]);
      assert.doesNotThrow(() => assertClean({ key: final.key, value: final.value, reason: final.reason }));
    }
  }
});

test('M6 一致性矩阵：topic 或 tags 命中也一样（写入侧扫全部字段，提取侧拼 topic+summary）', () => {
  for (const [label, summary] of SECRETS.slice(0, 12)) {
    // 放 topic 里：提取侧拼 `${topic} ${summary}` 必须丢
    const inTopic = filterCandidates([candidate(summary, '这是一条足够长的普通摘要内容')], LIMITS);
    assert.equal(inTopic.length, 0, `[${label}] 敏感内容在 topic 里时 filterCandidates 应丢弃`);
    assert.throws(() => assertClean({ key: summary }), /敏感信息/, `[${label}] assertClean 扫 key 应拒绝`);
    // tags 里：写入侧必须拒绝（提取侧目前不检查 tags，见下方专门用例）
    assert.throws(() => assertClean({ key: '普通主题', value: '普通摘要', reason: '', 'tags[0]': summary }), /敏感信息/,
      `[${label}] assertClean 扫 tags 应拒绝`);
  }
  // scanFields 逐字段扫描：location 是字段名，结果不泄露原文
  const fields = scanFields({ key: 'ghp_abcdefghijklmnop', value: '正常内容', reason: null });
  assert.equal(fields.length, 1);
  assert.equal(fields[0].location, 'key');
  assert.ok(fields[0].masked.includes('…'));
  assert.ok(!fields[0].masked.includes('ghp_abcdefghijklmnop'));
});

test('M6：全部正常文本，filterCandidates 保留且 assertClean 放行（不误杀）', () => {
  for (const [label, summary] of NORMALS) {
    const kept = filterCandidates([candidate('正常偏好', summary)], LIMITS);
    assert.equal(kept.length, 1, `[${label}] filterCandidates 误杀：${summary}`);
    const final = toRememberCandidate(kept[0]);
    assert.doesNotThrow(() => assertClean({ key: final.key, value: final.value, reason: final.reason }),
      `[${label}] assertClean 误杀：${summary}`);
    assert.equal(containsSecret(summary), false, `[${label}] containsSecret 误杀：${summary}`);
  }
});

test('M6：边界样本（短占位符/短数字/普通赋值）两边都不命中', () => {
  const boundary = [
    ['sk- 不足 8 位', 'sk-1234567 只是占位'],
    ['ghp_ 不足 16 位', 'ghp_abcdefghijklmno'],
    ['xoxb- 不足 8 位', 'xoxb-1234567'],
    ['AKIA 不足 12 位', 'AKIAIOSFODNN'],
    ['AIza 不足 16 位', 'AIzaSyAbcdefgh12345'],
    ['15 位数字', '订单号 123456789012345'],
    ['15 位以上但非字母数字混排全中文', '配置项 = 这是一个很长的中文值'],
    ['短英文赋值', 'debug: true'],
    ['短数字赋值', 'port: 8080'],
  ];
  for (const [label, text] of boundary) {
    const kept = filterCandidates([candidate('边界', text)], LIMITS);
    assert.equal(kept.length, 1, `[${label}] filterCandidates 不应误杀：${text}`);
    assert.equal(containsSecret(text), false, `[${label}] containsSecret 不应命中：${text}`);
    assert.doesNotThrow(() => assertClean({ value: text }), `[${label}] assertClean 不应拒绝：${text}`);
  }
});

test('M6：规则对象带 /g 标志时重复调用也不漂移（scanText/containsSecret 从 lastIndex 0 开始）', () => {
  const gRule = [{ name: 'g', pattern: /secret-[0-9]+/g }];
  assert.equal(containsSecret('a secret-1 b secret-2', gRule), true);
  assert.equal(containsSecret('a secret-1 b secret-2', gRule), true);
  const first = scanText('secret-1', 'value', gRule);
  const second = scanText('secret-1', 'value', gRule);
  assert.deepEqual(first.map(f => f.rule), ['g']);
  assert.deepEqual(second.map(f => f.rule), ['g']);
  assert.equal(first[0].sha256_16, second[0].sha256_16);
});

test('M6：提取侧不扫 tags 的已知口径——写入侧会拒绝，filterCandidates 仍放行（记录差异）', () => {
  // 当前 filterCandidates 只看 topic + summary；tags 里的密钥会在写入侧被 assertClean 拦下。
  const raw = [{ topic: '部署凭据', summary: '普通正文内容', tags: ['ghp_abcdefghijklmnopqrstuvwxyz0123', 'b', 'c'], confidence: '高', reason: '' }];
  const kept = filterCandidates(raw, LIMITS);
  assert.equal(kept.length, 1, '提取侧不扫 tags（现有行为）');
  const final = toRememberCandidate(kept[0]);
  assert.throws(() => assertClean({ key: final.key, value: final.value, reason: final.reason, 'tags[0]': final.tags[0] }), /敏感信息/);
});
