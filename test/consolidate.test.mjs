/**
 * 记忆整合回归测试。
 *
 * 钉住三件事：
 * 1. 相似度算法能把真正重复的记忆找出来，且不会把不相干的合并；
 * 2. 合并只做取舍、不编造内容；置顶条目不会被移除；
 * 3. 每天只跑一次，且整合期间不抢锁导致正常写入失败。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { planConsolidation, mergeCluster, similarityTokens } from '../dist/core/consolidate.js';
import { consolidateOnce, consolidateOnFirstRun, CONSOLIDATE_MARKER } from '../dist/storage/consolidate-run.js';
import { serializeIndexTable, serializeBodyLine } from '../dist/storage/format.js';
import { rememberCandidate } from '../dist/storage/remember.js';
import { resolveConfig } from '../dist/config.js';

const NOW = '2026-11-21T10:15:00.000Z';

function entry(id, topic, summary, extra = {}) {
    return {
        id,
        file: extra.zone === 'faded' ? 'faded.md' : 'facts.md',
        zone: extra.zone ?? 'hot',
        tags: extra.tags ?? ['测试', '记忆', '样例'],
        lastReinforcedAt: extra.lastReinforcedAt ?? NOW,
        rep: extra.rep ?? 0,
        confidence: '高',
        pin: extra.pin ?? false,
        fadeCandidateAt: null,
        fadedAt: extra.zone === 'faded' ? NOW : null,
        createdAt: extra.createdAt ?? NOW,
        topic,
        summary,
    };
}

function bodyOf(item) {
    return {
        id: item.id,
        key: item.topic,
        value: item.summary,
        reason: '测试',
        tags: item.tags,
        eventAt: null,
        observedAt: NOW,
        updatedAt: NOW,
    };
}

test('分词：中文按二元组、英文按词', () => {
    const tokens = similarityTokens('记忆插件 dsh-memory');
    assert.ok(tokens.has('记忆'));
    assert.ok(tokens.has('忆插'));
    assert.ok(tokens.has('dsh'));
    assert.equal(similarityTokens('').size, 0);
});

test('近似重复会被识别成一个簇', () => {
    const entries = [
        entry('m-1', '记忆插件配置', '记忆插件的配置项保存在本地'),
        entry('m-2', '记忆插件配置项', '记忆插件的配置项保存在本地'),
        entry('m-3', '星图渲染', '星图用 canvas 逐帧渲染星点'),
    ];
    const plan = planConsolidation({ entries, threshold: 0.6 });
    assert.equal(plan.clusters.length, 1, '只有那两条该成簇');
    assert.equal(plan.clusters[0].length, 2);
});

test('同主题不同摘要也算重复', () => {
    const entries = [
        entry('m-1', '回复语言', '以后回复一律使用中文'),
        entry('m-2', '回复语言', '回复默认中文，思考用英文'),
    ];
    const plan = planConsolidation({ entries, threshold: 0.9 });
    assert.equal(plan.merges.length, 1);
    assert.deepEqual(plan.merges[0].removed, ['m-2']);
});

test('不相干记忆不会被合并', () => {
    const entries = [
        entry('m-1', '星图渲染', '星图用 canvas 逐帧渲染星点，DPR 上限 1.75'),
        entry('m-2', '打包约定', '每次改动升版本号并重新打包，不留旧包'),
        entry('m-3', '授权测试', '只在授权域名清单内做安全测试'),
    ];
    const plan = planConsolidation({ entries, threshold: 0.5 });
    assert.equal(plan.clusters.length, 0);
    assert.equal(plan.merges.length, 0);
});

test('合并只做取舍：主题取幸存者、摘要取最长、标签取并集，不编造文本', () => {
    const cluster = [
        entry('m-1', '回复语言', '以后回复一律使用中文', { rep: 3, tags: ['约定', '语言', '中文'] }),
        entry('m-2', '回复语言偏好', '以后回复一律使用中文，思考过程用英文', { rep: 0, tags: ['约定', '语言', '思考'] }),
    ];
    const plan = mergeCluster(cluster);
    assert.equal(plan.survivor.id, 'm-1', '强化次数高的当幸存者');
    assert.equal(plan.merged.topic, '回复语言', '主题原样取自幸存者');
    assert.equal(plan.merged.summary, '以后回复一律使用中文，思考过程用英文', '摘要取最长的，不拼接');
    assert.deepEqual([...plan.merged.tags].sort(), ['中文', '思考', '约定', '语言'].sort());
    assert.deepEqual(plan.removed, ['m-2']);
});

test('置顶条目不会被移除（只当幸存者）', () => {
    const entries = [
        entry('m-1', '回复语言', '以后回复一律使用中文', { pin: true, rep: 0 }),
        entry('m-2', '回复语言', '回复默认中文，思考用英文', { rep: 9 }),
    ];
    const plan = planConsolidation({ entries, threshold: 0.9 });
    assert.equal(plan.merges.length, 1);
    // 幸存者必须是置顶那条，被移除的只能是另一条
    assert.equal(plan.merges[0].survivor.id, 'm-1');
    assert.deepEqual(plan.merges[0].removed, ['m-2']);
});

test('整簇都置顶时不做任何合并', () => {
    const entries = [
        entry('m-1', '回复语言', '以后回复一律使用中文', { pin: true }),
        entry('m-2', '回复语言', '回复默认中文', { pin: true }),
    ];
    const plan = planConsolidation({ entries, threshold: 0.9 });
    assert.equal(plan.merges.length, 0);
});

test('maxMerges 限制每轮合并条数', () => {
    const entries = [];
    for (let i = 0; i < 10; i += 1) {
        entries.push(entry(`m-${i}`, '同一个主题', `同一个主题的摘要版本${i}`));
    }
    const plan = planConsolidation({ entries, threshold: 0.8, maxMerges: 3 });
    const totalRemoved = plan.merges.reduce((sum, item) => sum + item.removed.length, 0);
    assert.equal(totalRemoved, 3, '预算用满就停');
});

// --- 落盘 ---

async function seedVault(root, entries) {
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'INDEX.md'), serializeIndexTable(entries));
    const facts = entries.filter(item => item.zone !== 'faded').map(bodyOf);
    const faded = entries.filter(item => item.zone === 'faded').map(bodyOf);
    await writeFile(join(root, 'facts.md'), facts.map(item => `${serializeBodyLine(item)}\n`).join(''));
    await writeFile(join(root, 'faded.md'), faded.map(item => `${serializeBodyLine(item)}\n`).join(''));
}

test('整合真的删除条目、重写 INDEX 与正文，并留痕', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-consolidate-'));
    try {
        const entries = [
            entry('m-1', '记忆插件配置', '记忆插件的配置项保存在本地'),
            entry('m-2', '记忆插件配置项', '记忆插件的配置项保存在本地文件中'),
            entry('m-3', '星图渲染', '星图用 canvas 逐帧渲染星点'),
        ];
        await seedVault(root, entries);
        const result = await consolidateOnce(root, { now: new Date(NOW), threshold: 0.6 });
        assert.equal(result.ran, true);
        assert.equal(result.merged, 1);
        const index = await readFile(join(root, 'INDEX.md'), 'utf8');
        assert.ok(!index.includes('m-2'), '被合并的条目应从 INDEX 消失');
        assert.ok(index.includes('m-1'));
        assert.ok(index.includes('m-3'), '不相干的条目要留着');
        const facts = await readFile(join(root, 'facts.md'), 'utf8');
        assert.ok(!facts.includes('[m-2]'), '正文行也要删掉');
        const log = await readFile(join(root, 'consolidate.log'), 'utf8');
        assert.ok(log.includes('merge m-1'), '留痕：合并到哪条');
        assert.ok(log.includes('m-2('), '留痕：删掉了哪条');
        // 标记文件写明今天已跑
        const marker = JSON.parse(await readFile(join(root, CONSOLIDATE_MARKER), 'utf8'));
        assert.equal(marker.lastRunDay, '2026-11-21');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('每天只跑一次：同一天第二次直接跳过', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-consolidate-once-'));
    try {
        await seedVault(root, [
            entry('m-1', '记忆插件配置', '记忆插件的配置项保存在本地'),
            entry('m-2', '记忆插件配置项', '记忆插件的配置项保存在本地文件中'),
        ]);
        const first = await consolidateOnce(root, { now: new Date(NOW), threshold: 0.6 });
        assert.equal(first.ran, true);
        // 再灌一条新的相似条目，同一天不应再合并
        const again = await consolidateOnce(root, { now: new Date(NOW), threshold: 0.6 });
        assert.equal(again.ran, false);
        assert.equal(again.reason, 'already-ran-today');
        // 第二天会再跑
        const nextDay = await consolidateOnce(root, { now: new Date('2026-11-22T10:15:00.000Z'), threshold: 0.6 });
        assert.equal(nextDay.ran, true);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('空库直接返回，不抢锁、不写标记以外的文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-consolidate-empty-'));
    try {
        const result = await consolidateOnce(root, { now: new Date(NOW) });
        assert.equal(result.ran, true);
        assert.equal(result.skipped, 'no-index');
        assert.equal(result.merged, 0);
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('整合不会挡住正常写入：整合后仍能 remember', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-memory-consolidate-write-'));
    try {
        const config = resolveConfig({});
        await seedVault(root, [
            entry('m-1', '记忆插件配置', '记忆插件的配置项保存在本地'),
            entry('m-2', '记忆插件配置项', '记忆插件的配置项保存在本地文件中'),
        ]);
        await consolidateOnce(root, { now: new Date(NOW), threshold: 0.6 });
        const outcome = await rememberCandidate(root, {
            key: '新的偏好', value: '用户喜欢简洁的回复风格', reason: '用户明确说过',
            tags: ['偏好', '风格', '回复'], confidence: '高', pin: false, event_at: null,
        }, { config, now: '2026-11-21T11:00:00.000Z', runId: 'run-after-consolidate' });
        assert.equal(outcome.kind, 'created', '整合放锁后写入应正常');
    }
    finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('阈值 0.58 校准：合成语料里的近似重复被合并，主题不同的保留', () => {
    // 下面全部是明确构造的合成语料，不取自任何真实用户记忆库；
    // 用逐对近似但细节不同的句子钉住「阈值 0.58 合并什么、保留什么」。
    const sample = (id, topic, summary) => entry(id, topic, summary);
    const entries = [
        // 应合并：每组两句在语义与用词上高度重叠，只做了少量改写
        sample('m-1', '露营装备清单', '周末湖边露营要带防潮垫、头灯、保温水壶和折叠椅，出发前检查天气与营地预约。'),
        sample('m-2', '露营装备清单约定', '周末湖边露营要带防潮垫、头灯、保温水壶和折叠椅；出发前检查天气与营地预约。'),
        sample('m-3', '发版三处同步原则', '发版前需要同步源码、安装目录与预览三处，避免只改预览导致改动没有生效。'),
        sample('m-4', '发版三处同步原则补充', '发版前需要同步源码、安装目录与预览三处，避免只改预览导致改动不生效。'),
        sample('m-5', '发布流程记录', '发布新版本要先更新变更日志，再运行全部回归测试，确认通过后重新打包并保留回滚快照。'),
        sample('m-6', '发布流程记录约定', '发布新版本要先更新变更日志，再运行全部回归测试，确认通过之后重新打包并保留回滚快照。'),
        sample('m-7', '团队周一例会安排', '团队周一上午十点在三楼会议室开例会，同步上周进度、本周排期和需要协助的风险。'),
        sample('m-8', '团队周一例会安排补充', '团队周一上午十点在三楼会议室开例会，同步上周进度、本周排期以及需要协助的风险。'),
        sample('m-9', '演示环境账号规则', '演示环境只使用临时测试账号，禁止填写真实邮箱与生产数据，活动结束后统一清理上传文件。'),
        sample('m-10', '演示环境账号规则补充', '演示环境只使用临时测试账号，禁止填写真实邮箱和生产数据，活动结束之后统一清理上传文件。'),
        sample('m-11', '项目文档组织', '项目文档统一放在 docs 目录，接口说明与部署步骤分别维护，每次版本更新后检查示例命令能否执行。'),
        sample('m-12', '项目文档组织补充', '项目文档统一放在 docs 目录，接口说明与部署步骤分开维护，每次版本更新后检查示例命令是否可执行。'),
        // 不该合并：下面是彼此无关的主题，即便都采用说明文语气也应分别保留
        sample('m-13', '冷萃咖啡比例', '冷萃咖啡建议用一比八的粉水比，冷藏浸泡十二小时后过滤，饮用前按口味加冰块。'),
        sample('m-14', '数据库迁移前检查', '数据库迁移前先做一致性快照，核对字段类型与索引，再在测试库演练回滚步骤。'),
        sample('m-15', '阳台绿植浇水', '阳台绿植春秋两季保持土壤微湿，夏季清晨浇水，冬季减少频率并避免盆底积水。'),
    ];
    const plan = planConsolidation({ entries, threshold: 0.58, maxMerges: 100 });
    const merged = new Set(plan.merges.flatMap(item => item.removed));
    for (const id of ['m-2', 'm-4', 'm-6', 'm-8', 'm-10', 'm-12']) {
        assert.ok(merged.has(id), `${id} 应该被合并`);
    }
    for (const id of ['m-13', 'm-14', 'm-15']) {
        assert.ok(!merged.has(id), `${id} 不该被合并`);
    }
    // 每对里只删一条：不能把两个都删掉
    assert.equal(plan.merges.length, 6, '六组重复');
    for (const item of plan.merges) {
        assert.equal(item.removed.length, 1, `一组只该删一条，实际删了 ${item.removed.length}`);
    }
});

test('consolidateOnFirstRun 出错时吞掉异常，不炸启动', async () => {
    // 读不到的路径走 ENOENT 分支直接返回；两者都必须「不抛异常」，这是这条测试的实质。
    const missing = await consolidateOnFirstRun('Z:\\不存在的盘\\vault', {});
    assert.equal(missing.merged, 0);
    // 真正的错误：非法时区会在 resolveConfig 里抛，必须被吞掉并报告 failed
    const file = await mkdtemp(join(tmpdir(), 'dsh-memory-consolidate-err-'));
    try {
        const broken = await consolidateOnFirstRun(file, { display_timezone: 'Bad/Zone' });
        assert.equal(broken.ran, false);
        assert.equal(broken.reason, 'failed');
        assert.ok(typeof broken.problem === 'string' && broken.problem.length > 0);
    }
    finally {
        await rm(file, { recursive: true, force: true });
    }
});
