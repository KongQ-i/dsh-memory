/**
 * 小时归档的确定性计划（v6 §6.4 的第 2、7 步）。
 *
 * 这里只把「命中聚合 → 强化 → 状态/容量计划 → 报告」组装成一个结果，
 * 不读文件、不写文件；候选抽取与配额属于后续阶段，用 `counts` 传入。
 */
import { resolveConfig } from "../config.js";
import { createDecayPolicy } from "./decay.js";
import { planHour } from "./plan-hour.js";
import { aggregateHits } from "./reinforcement.js";
import { createTransitionGuard } from "./transition-guard.js";
const ZERO_COUNTS = {
    created: 0, updated: 0, conflicted: 0, pendingRows: 0, gapHours: 0,
};
/** 按展示时区格式化整点，带真实偏移（例如 `2026-11-20T18:00:00+08:00`）。 */
export function formatArchiveHour(hour, timeZone) {
    const date = new Date(hour);
    if (!Number.isFinite(date.getTime()))
        throw new TypeError('归档时间无效');
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(date);
    const pick = (type) => parts.find(part => part.type === type)?.value ?? '00';
    const offset = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' })
        .formatToParts(date)
        .find(part => part.type === 'timeZoneName')?.value
        .replace('GMT', '') || '+00:00';
    return `${pick('year')}-${pick('month')}-${pick('day')}T`
        + `${pick('hour')}:${pick('minute')}:${pick('second')}${offset}`;
}
function countTransitions(transitions) {
    let candidates = 0;
    let fadedOut = 0;
    let revived = 0;
    let trashed = 0;
    for (const transition of transitions) {
        if (transition.kind === 'candidate')
            candidates += 1;
        else if (transition.kind === 'fade' || transition.kind === 'crowded')
            fadedOut += 1;
        else if (transition.kind === 'revive')
            revived += 1;
        else if (transition.kind === 'trash')
            trashed += 1;
    }
    return { candidates, fadedOut, revived, trashed };
}
export function planHourlyArchive(input) {
    const config = resolveConfig(input.config);
    const decay = input.decay ?? createDecayPolicy(config);
    const guard = input.guard ?? createTransitionGuard(config);
    const counts = { ...ZERO_COUNTS, ...input.counts };
    const hits = aggregateHits(input.hits, input.hour, config.rep_per_hour_cap);
    const plan = planHour({
        entries: input.entries,
        hits,
        now: input.now,
        clockStable: input.clockStable,
        decay,
        guard,
        config,
    });
    const transitionCounts = countTransitions(plan.transitions);
    const hot = plan.entries.filter(entry => entry.zone === 'hot').length;
    const faded = plan.entries.length - hot;
    const reportParts = [
        formatArchiveHour(input.hour, config.display_timezone),
        `新增 ${counts.created} 更新 ${counts.updated} 冲突 ${counts.conflicted} `
            + `候选 ${transitionCounts.candidates} 移冷 ${transitionCounts.fadedOut} `
            + `复活 ${transitionCounts.revived} 移入回收站 ${transitionCounts.trashed}`,
        `热 ${hot} 冷 ${faded}`,
        `pending ${counts.pendingRows}`,
        `gap ${counts.gapHours}`,
    ];
    // 熔断/时钟告警必须写进报告正文：之前 warning 只在返回对象里，报告与日志都看不到。
    if (plan.warning !== null)
        reportParts.push(plan.warning);
    const reportLine = reportParts.join(' | ');
    return {
        entries: plan.entries,
        reportLine,
        counts,
        warning: plan.warning,
        admissionPaused: plan.admissionPaused,
        unknownHitIds: plan.unknownHitIds,
        reinforced: hits.size,
        transitionCounts,
        // 归档层要靠它决定正文怎么搬、怎么删（移冷搬行、trash 删行）。
        transitions: plan.transitions,
        trashReasons: plan.trashReasons,
    };
}
