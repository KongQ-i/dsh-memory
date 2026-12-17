/**
 * 记忆库只读状态：面板与 `memory_status` 工具共用同一份实现。
 *
 * 失败只报告类别，不回显文件内容（v6 §7.1）。
 *
 * 面板星图需要逐条记忆（时间 / 主题 / 区 / 标签），所以状态里带一份精简视图：
 * 只给面板渲染用的字段，摘要截断到 120 字，不返回正文路径之外的任何磁盘内容。
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseIndexTable } from "./format.js";
const SUMMARY_LIMIT = 120;
function clip(text, limit) {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length <= limit ? flat : `${flat.slice(0, limit)}…`;
}
function errorCode(error) {
    return typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
}
export async function readIndexStatus(root, read = path => readFile(path, 'utf8'), now = () => new Date()) {
    const indexPath = join(root, 'INDEX.md');
    const base = {
        root,
        indexPath,
        generatedAt: now().toISOString(),
        rows: 0,
        hot: 0,
        faded: 0,
        pinned: 0,
        newestReinforcedAt: null,
        entries: [],
    };
    let text;
    try {
        text = await read(indexPath);
    }
    catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT')
            return { ...base, ok: true, indexExists: false };
        return { ...base, ok: false, indexExists: false, problem: `无法读取 INDEX（${code ?? '未知错误'}）` };
    }
    try {
        const entries = parseIndexTable(text);
        const stars = entries
            .map(entry => ({
            id: entry.id,
            topic: clip(entry.topic, 40),
            summary: clip(entry.summary, SUMMARY_LIMIT),
            zone: entry.zone,
            tags: entry.tags.slice(0, 6),
            pin: entry.pin,
            confidence: entry.confidence,
            rep: entry.rep,
            createdAt: entry.createdAt,
            lastReinforcedAt: entry.lastReinforcedAt,
        }))
            .sort((left, right) => (left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0));
        return {
            ...base,
            ok: true,
            indexExists: true,
            rows: entries.length,
            hot: entries.filter(entry => entry.zone === 'hot').length,
            faded: entries.filter(entry => entry.zone === 'faded').length,
            pinned: entries.filter(entry => entry.pin).length,
            newestReinforcedAt: entries.reduce((latest, entry) => (latest === null || entry.lastReinforcedAt > latest ? entry.lastReinforcedAt : latest), null),
            entries: stars,
        };
    }
    catch {
        return { ...base, ok: false, indexExists: true, problem: 'INDEX 不符合 13 列契约，需要人工核对' };
    }
}
export function refusedStatus(root, problems) {
    return {
        ok: false,
        root,
        indexPath: join(root, 'INDEX.md'),
        indexExists: false,
        rows: 0,
        hot: 0,
        faded: 0,
        pinned: 0,
        newestReinforcedAt: null,
        generatedAt: new Date().toISOString(),
        entries: [],
        problem: problems.join('；'),
    };
}
