export function dedupeBodies(bodies) {
    const positions = new Map();
    const kept = [];
    const removed = [];
    for (const body of bodies) {
        const existing = positions.get(body.id);
        if (existing === undefined) {
            positions.set(body.id, kept.length);
            kept.push(body);
            continue;
        }
        removed.push(kept[existing]);
        kept[existing] = body;
    }
    return { kept, removed };
}
/** 同一 key 出现多条时保留最近更新的一条，其余计入 removed。 */
export function dedupeByKey(bodies) {
    const positions = new Map();
    const kept = [];
    const removed = [];
    for (const body of bodies) {
        const existing = positions.get(body.key);
        if (existing === undefined) {
            positions.set(body.key, kept.length);
            kept.push(body);
            continue;
        }
        const current = kept[existing];
        // 时间相同保留先出现的一条：没有"更新"，就不该改变顺序。
        if (body.updatedAt > current.updatedAt) {
            removed.push(current);
            kept[existing] = body;
        }
        else {
            removed.push(body);
        }
    }
    return { kept, removed };
}
