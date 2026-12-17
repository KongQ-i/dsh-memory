import { resolveConfig } from "../config.js";
import { proposeCapacityTrash, proposeCrowdedTransitions, proposeFadedTrim } from "./capacity.js";
import { createDecayPolicy } from "./decay.js";
import { applyReinforcement } from "./reinforcement.js";
import { nextTransition } from "./state-machine.js";
import { epochMillis } from "./time.js";
import { createTransitionGuard, guardTransitions } from "./transition-guard.js";
function applyTransitions(entries, transitions) {
    const changes = new Map(transitions.map(transition => [transition.id, transition]));
    return entries.flatMap(entry => {
        const change = changes.get(entry.id);
        return change ? (change.after === null ? [] : [change.after]) : [entry];
    });
}
export function planHour(input) {
    epochMillis(input.now);
    const ids = new Set(input.entries.map(entry => entry.id));
    if (ids.size !== input.entries.length)
        throw new Error('INDEX 含重复 id');
    const config = resolveConfig(input.config);
    const unknownHitIds = [...input.hits.keys()].filter(id => !ids.has(id));
    if (!input.clockStable) {
        const hotRows = input.entries.filter(entry => entry.zone === 'hot').length;
        return {
            entries: input.entries, transitions: [], unknownHitIds,
            warning: 'clock-warn', hotRows,
            admissionPaused: hotRows > config.index_max_rows || input.entries.length >= config.memory_max_entries,
        };
    }
    const decay = input.decay ?? createDecayPolicy(config);
    const guard = input.guard ?? createTransitionGuard(config);
    const reinforced = input.entries.map(entry => {
        const hit = input.hits.get(entry.id);
        return hit ? applyReinforcement(entry, hit) : entry;
    });
    const proposed = [];
    for (const entry of reinforced) {
        const age = decay.evaluate(entry, input.now);
        if (!Number.isFinite(age.strength) || age.strength < 0 || age.strength > 1) {
            throw new RangeError('衰减策略必须返回 [0, 1] 范围的 R');
        }
        const transition = nextTransition(entry, {
            now: input.now,
            effectiveAgeHours: age.effectiveAgeHours,
            hit: input.hits.has(entry.id),
            strongHit: input.hits.get(entry.id)?.strong ?? false,
            clockStable: true,
        }, config);
        if (transition)
            proposed.push(transition);
    }
    // 衰减流转与热区降级都要过熔断；容量删除单独算（有界，不过熔断，理由见 capacity.js）。
    proposed.push(...proposeCrowdedTransitions({
        entries: applyTransitions(reinforced, proposed), now: input.now, decay, config,
    }));
    const { transitions, warning } = guardTransitions(reinforced, proposed, guard);
    const afterDecay = applyTransitions(reinforced, transitions);
    // 顺序执行：容量删除会把冷区削下去，冷区上限必须按「删完之后」的集合再判，
    // 否则两路各按删除前的集合算一遍，会多删（删到总容量以下）。
    const capacityTrash = proposeCapacityTrash({ entries: afterDecay, now: input.now, decay, config });
    const capacityTrashed = new Set(capacityTrash.map(transition => transition.id));
    // 同一条目一轮只能有一种最终流转：容量回收优先，之前对它的移冷/复活/降级等流转被删除取代。
    // 否则报告里同一条同时算「流转」+「删除」，正文搬完又删会留下孤儿行、继续占容量。
    const keptTransitions = transitions.filter(transition => !capacityTrashed.has(transition.id));
    const alreadyTransformed = new Set(keptTransitions.map(transition => transition.id));
    const afterCapacity = afterDecay.filter(entry => !capacityTrashed.has(entry.id));
    // 冷区上限也在这里落地：库停在上限时，冷区回收是唯一能让新记忆进来的出口。
    const fadedTrim = proposeFadedTrim({
        entries: afterCapacity.filter(entry => !alreadyTransformed.has(entry.id)),
        now: input.now, decay, config,
    });
    const allTrashed = [...capacityTrash, ...fadedTrim];
    const trashed = new Set(allTrashed.map(transition => transition.id));
    const entries = trashed.size === 0 ? afterDecay : afterDecay.filter(entry => !trashed.has(entry.id));
    const allTransitions = [...keptTransitions, ...allTrashed];
    const hotRows = entries.filter(entry => entry.zone === 'hot').length;
    return {
        entries, transitions: allTransitions, unknownHitIds, warning,
        hotRows,
        admissionPaused: hotRows > config.index_max_rows || entries.length >= config.memory_max_entries,
    };
}
