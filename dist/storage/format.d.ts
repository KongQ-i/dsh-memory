/**
 * 磁盘格式编解码（v6 §5）。纯字符串 ↔ 对象，不触碰文件系统。
 *
 * 设计约束：
 * - 解析是运行时校验，不是类型断言。字段缺失、枚举越界、时间非法、id 重复都抛错。
 * - 错误消息只带文件名、行号、字段名，不回显内容（对齐 v6 §7.1 的拒绝日志规则）。
 * - 只生成可被本模块解析回来的输出；两侧共用同一组校验，避免序列化静默产生坏行。
 * - 保留序列（正文的 ` ——` 与 `；<字段>:`、pending 的 ` | `）由写入侧拒绝，
 *   不擅自发明转义方案。格式本身的弱点是已知缺口，需产品决策。
 */
import type { BodyLine, Hit, IndexEntry, PendingEntry } from '../contracts.js';
export declare function serializeIndexTable(entries: readonly IndexEntry[]): string;
export declare function parseIndexTable(text: string): readonly IndexEntry[];
export declare function serializeBodyLine(entry: BodyLine): string;
export declare function parseBodyLine(line: string, where?: string): BodyLine;
export declare function parseBodyDocument(text: string): readonly BodyLine[];
export declare function serializeHitLine(hit: Hit): string;
export declare function parseHitLine(line: string, session: string, where?: string): Hit;
export declare function parseHitLog(text: string, session: string): readonly Hit[];
export declare function serializePendingLine(entry: PendingEntry): string;
export declare function parsePendingLine(line: string, where?: string): PendingEntry;
export declare function parsePendingDocument(text: string): readonly PendingEntry[];
