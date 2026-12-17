/**
 * 敏感过滤回归：从「裸子串」改成「赋值式 / 形态式」判定。
 *
 * 旧实现 `/密码/`、`/token/i`、`/secret/i` 命中即整条丢弃，实测 5 条正常偏好全被误杀。
 * 新判定必须同时满足两点：正常提到这些词的记忆要保留；真密钥一条都不能漏。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { filterCandidates, SENSITIVE_PATTERNS } from '../dist/core/extract-rules.js';

const LIMITS = { maxCandidates: 20, minSummaryChars: 8, maxSummaryChars: 180 };

function kept(raw) {
    return filterCandidates(raw, LIMITS).map(item => item.topic);
}

function candidate(topic, summary, extra = {}) {
    return { topic, summary, tags: [], confidence: '高', reason: '', ...extra };
}

test('敏感模式是导出的常量数组，每条都是正则', () => {
    assert.ok(Array.isArray(SENSITIVE_PATTERNS));
    assert.ok(SENSITIVE_PATTERNS.length >= 5);
    for (const pattern of SENSITIVE_PATTERNS) assert.ok(pattern instanceof RegExp);
});

test('正常提到 token / 密码 / secret / key / 凭证 的记忆全部保留', () => {
    const normal = [
        candidate('实验方法', '我在用 token 计数做实验，统计上下文长度'),
        candidate('课程学习', '密码学这门课我只看公开课，不碰实战'),
        candidate('命名习惯', 'secret 这个词我常用来命名变量'),
        candidate('接口流程', '这个 API key 的读取流程要记住，只读不写'),
        candidate('凭证管理', '我习惯把凭证放系统钥匙串'),
    ];
    const out = filterCandidates(normal, LIMITS);
    assert.equal(out.length, 5, `误杀：${normal.map(item => item.topic).join(',')} 只剩 ${out.length} 条`);
    assert.deepEqual(out.map(item => item.topic), normal.map(item => item.topic));
});

test('中文密钥赋值式仍被丢弃：密码是/密码：/口令为', () => {
    const dropped = [
        candidate('后台密码', '登录后台的密码：abc123，别记进文档'),
        candidate('闸机口令', '闸机口令为 open1234'),
        candidate('服务器密码', '服务器密码是 Zx9!mQ2p'),
    ];
    assert.deepEqual(kept(dropped), []);
});

test('英文密钥赋值式仍被丢弃：password = / api_key: ', () => {
    const dropped = [
        candidate('测试库口令', 'password = "hunter2..." 这是测试库的'),
        candidate('接口凭据', 'api_key: 8f2c1d9e4b7a3f60'),
        candidate('生产令牌', 'access_token = abcdef1234567890xyz'),
    ];
    assert.deepEqual(kept(dropped), []);
});

test('任意字段赋值 + 长密钥值仍被丢弃（字段名不在清单里）', () => {
    const dropped = [
        candidate('部署键', 'deploy_key = 9f2a7c4b1d3e5f60718293a4b5c6d7e8'),
        candidate('签名盐', 'signingSalt: b7Kq2Zr9Tn4Wx1Pc8Lm0'),
    ];
    assert.deepEqual(kept(dropped), []);
});

test('已知密钥前缀与形态 5 类全部丢弃', () => {
    const dropped = [
        // sk- 前缀
        candidate('部署密钥', '部署用的 key 是 sk-live-xxxxxxxxxxxxxxxx 别外传'),
        // GitHub ghp_
        candidate('GitHub 令牌', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789 这个已经作废'),
        // JWT
        candidate('登录票据', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N'),
        // PEM 私钥
        candidate('私钥文件', '-----BEGIN RSA PRIVATE KEY----- MIIEow 开头的那份'),
        // AWS access key
        candidate('云厂商凭据', 'AKIAIOSFODNN7EXAMPLE 是示例但不该记'),
    ];
    assert.deepEqual(kept(dropped), []);
});

test('占位符与库别名不误杀：sk-xxx / sk-learn', () => {
    const out = filterCandidates([
        candidate('占位写法', '文档里统一用 sk-xxx 表示这里要填密钥'),
        candidate('别名习惯', '我习惯把 scikit-learn 简写成 sk-learn 来搜索'),
    ], LIMITS);
    assert.equal(out.length, 2, '过短的占位符和库别名不该被当成密钥');
});

test('PII 按号码形态拦：身份证号/银行卡号丢失，偏好保留', () => {
    const dropped = [
        candidate('证件信息', '身份证 11010519491231002X 已经过期'),
        candidate('卡号备忘', '银行卡 6222021234567890123 别外传'),
    ];
    assert.deepEqual(kept(dropped), []);
    const out = filterCandidates([
        candidate('照片管理', '我不把身份证照片放云端，只留本地'),
        candidate('银行卡偏好', '信用卡账单只在手机上看，不用邮件'),
    ], LIMITS);
    assert.equal(out.length, 2, '提到证件/银行卡本身不是泄漏');
});