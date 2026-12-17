const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
/** 自由文本单字段上限，防止单条记忆撑爆 INDEX.md / facts.md。 */
export const MAX_FIELD_CHARS = 4000;
/**
 * 落盘格式的保留序列。写入侧（storage/format.js）在序列化时才会拒绝它们，
 * 那时已经在锁里、事务已准备，一条坏候选能让整轮归档或整批导入抛错。
 * 因此在入口就拒掉：候选永远进不了 pending.md。
 */
const REASON_SEPARATOR = ' ——';
const BODY_FIELD_SEPARATOR = /；\s*(?:tags|event_at|observed_at|updated_at):/;
const PENDING_SEPARATOR = ' | ';
/** 与 format.js 的 assertTags 保持一致：标签不能含逗号、不能重复、首尾无空白。 */
function assertTagContract(tag, where) {
    if (tag !== tag.trim())
        throw new TypeError(`${where} 首尾不得有空白`);
    if (tag.includes(','))
        throw new TypeError(`${where} 不得包含逗号`);
    if (BODY_FIELD_SEPARATOR.test(tag))
        throw new TypeError(`${where} 含保留字段分隔序列`);
}
function assertWritableText(name, text) {
    // 落盘格式要求 topic/summary/正文等自由文本首尾无空白（format.ts assertTrimmed）。
    // 入口不先拦，坏候选会进规划/序列化阶段才抛错，拖垮整批导入或让 pending 反复卡在归档里（L2）。
    if (text !== text.trim())
        throw new TypeError(`${name} 首尾不得有空白`);
    if (text.includes(REASON_SEPARATOR))
        throw new TypeError(`${name} 含保留序列 ——`);
    if (BODY_FIELD_SEPARATOR.test(text))
        throw new TypeError(`${name} 含保留字段分隔序列`);
    if (text.includes(PENDING_SEPARATOR))
        throw new TypeError(`${name} 含保留分隔符 |`);
}
/**
 * 单条候选是否一定能落盘。所有写入路径（memory_remember、导入、pending 重放、inbox）
 * 都必须过这一关：storage 层不信任调用方，坏候选永远进不了 pending.md。
 */
export function assertCandidateWritable(candidate) {
    const input = candidate;
    const where = `候选「${String(input?.key ?? '').slice(0, 20)}」`;
    if (typeof input?.key !== 'string' || input.key.trim() === '')
        throw new TypeError(`${where} key 必须是非空字符串`);
    if (typeof input.value !== 'string' || input.value.trim() === '')
        throw new TypeError(`${where} value 必须是非空字符串`);
    if (typeof input.reason !== 'string')
        throw new TypeError(`${where} reason 必须是字符串`);
    const tags = Array.isArray(input.tags) ? input.tags : [];
    if (tags.length < 3 || tags.length > 6)
        throw new TypeError(`${where} tags 数量必须为 3 到 6`);
    for (const [name, text] of [['key', input.key], ['value', input.value], ['reason', input.reason]]) {
        if (/[\r\n\u2028\u2029]/.test(text))
            throw new TypeError(`${where} ${name} 不得包含换行`);
        if (text.length > MAX_FIELD_CHARS)
            throw new RangeError(`${where} ${name} 超过 ${MAX_FIELD_CHARS} 字符上限`);
    }
    if (input.key.includes(']'))
        throw new TypeError(`${where} key 不得包含右方括号`);
    assertWritableText(`${where} key`, input.key);
    assertWritableText(`${where} value`, input.value);
    assertWritableText(`${where} reason`, input.reason);
    const seenTags = new Set();
    tags.forEach((tag, index) => {
        if (typeof tag !== 'string' || tag.trim() === '')
            throw new TypeError(`${where} tags[${index}] 必须是非空字符串`);
        if (tag.length > MAX_FIELD_CHARS)
            throw new RangeError(`${where} tags[${index}] 超过 ${MAX_FIELD_CHARS} 字符上限`);
        assertTagContract(tag, `${where} tags[${index}]`);
        if (seenTags.has(tag))
            throw new TypeError(`${where} tags[${index}] 与前面的标签重复`);
        seenTags.add(tag);
    });
    return candidate;
}
/** 不抛错版本：给归档用，坏行需要被隔离而不是让整轮归档失败。 */
export function isCandidateWritable(candidate) {
    try {
        assertCandidateWritable(candidate);
        return true;
    }
    catch {
        return false;
    }
}
export function validatePathSegment(value) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(value) || value === '.' || value.includes('..')
        || value.endsWith('.') || reserved.test(value)) {
        throw new TypeError('路径片段无效');
    }
    return value;
}
export function validateRelativePath(value) {
    for (const segment of value.split('/'))
        validatePathSegment(segment);
    return value;
}
export function isValidEventDate(value) {
    if (value === null)
        return true;
    if (typeof value !== 'string' || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(value))
        return false;
    const full = value.length === 4 ? `${value}-01-01` : value.length === 7 ? `${value}-01` : value;
    const time = Date.parse(`${full}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === full;
}
function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function parseCandidates(input) {
    let data = input;
    if (typeof input === 'string') {
        try {
            data = JSON.parse(input);
        }
        catch {
            throw new TypeError('候选抽取结果不是合法 JSON');
        }
    }
    if (!isObject(data) || Object.keys(data).length !== 1 || !Array.isArray(data.candidates)) {
        throw new TypeError('候选抽取结果必须仅含 candidates 数组');
    }
    const keys = ['key', 'value', 'reason', 'tags', 'confidence', 'pin', 'event_at'];
    return data.candidates.map((value) => {
        if (!isObject(value) || Object.keys(value).length !== keys.length
            || !keys.every(key => Object.hasOwn(value, key))) {
            throw new TypeError('候选字段不符合契约');
        }
        if (typeof value.key !== 'string' || !value.key.trim()
            || typeof value.value !== 'string' || !value.value.trim()
            || typeof value.reason !== 'string'
            || !Array.isArray(value.tags) || value.tags.length < 3 || value.tags.length > 6
            || !value.tags.every((tag) => typeof tag === 'string' && tag.trim().length > 0)
            || (value.confidence !== '高' && value.confidence !== '中' && value.confidence !== '低')
            || typeof value.pin !== 'boolean' || !isValidEventDate(value.event_at)) {
            throw new TypeError('候选值不符合契约');
        }
        for (const [name, text] of [['key', value.key], ['value', value.value], ['reason', value.reason],
            ...value.tags.map((tag, index) => [`tags[${index}]`, tag])]) {
            if (text.length > MAX_FIELD_CHARS)
                throw new RangeError(`${name} 超过 ${MAX_FIELD_CHARS} 字符上限`);
        }
        // 正文与 pending 都是"一行一条"的自由文本，换行会破坏格式契约。
        for (const [name, text] of [['key', value.key], ['value', value.value], ['reason', value.reason]]) {
            if (/[\r\n\u2028\u2029]/.test(text))
                throw new TypeError(`${name} 不得包含换行`);
        }
        // 落盘格式的保留序列必须在入口拒绝：key 不能含 `]`（正文行靠它定界）。
        if (value.key.includes(']'))
            throw new TypeError('key 不得包含右方括号');
        assertWritableText('key', value.key);
        assertWritableText('value', value.value);
        assertWritableText('reason', value.reason);
        const seenTags = new Set();
        value.tags.forEach((tag, index) => {
            assertTagContract(tag, `tags[${index}]`);
            if (seenTags.has(tag))
                throw new TypeError(`tags[${index}] 与前面的标签重复`);
            seenTags.add(tag);
        });
        return {
            key: value.key,
            value: value.value,
            reason: value.reason,
            tags: [...value.tags],
            confidence: value.confidence,
            pin: value.pin,
            event_at: value.event_at,
        };
    });
}
