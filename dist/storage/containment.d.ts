/**
 * 真实文件系统层的包含性校验。
 *
 * `paths.isWithin` 只比较字符串；父目录是符号链接或 junction 时，词法上仍在根内，
 * 实际却写到根外。这里用 `realpath` 解析真实父目录后再判定一次。
 *
 * 边界：目标文件本身若已存在且是链接，会被 `join(parent, basename)` 覆盖成普通文件，
 * 不会顺着链接写出去；但"删除旧文件再写"的操作仍需调用方自己保证。
 */
import { realpath } from 'node:fs/promises';
export interface ContainmentDeps {
    readonly realpath: typeof realpath;
}
/**
 * 把 `root` 下的相对路径解析成真实绝对路径，并确认它没有因符号链接而越界。
 * 父目录必须已存在；目标文件可以不存在。
 */
export declare function resolveWithinRealRoot(root: string, relative: string, overrides?: Partial<ContainmentDeps>): Promise<string>;
/**
 * 在根目录内创建目录（逐级校验已有的最近祖先真实路径仍在根内）。
 *
 * 不能直接 `mkdir(dirname, { recursive: true })` 再校验：若 `hits` 已被替换成指向根外的
 * 符号链接，递归 mkdir 会先在根外把子目录建出来，再校验已经晚了。
 */
export declare function mkdirWithinRealRoot(root: string, relativeDir: string): Promise<string>;
/**
 * 追加写前的真实路径解析：目标文件若已存在且是指向根外的符号链接，必须拒绝
 * （appendFile 会跟随叶子链接写出根外；writeFileAtomic 的 rename 不会）。
 */
export declare function resolveForAppend(root: string, relative: string): Promise<string>;
/** 统一的安全追加：先确保目录安全创建，再校验真实目标未越界。 */
export declare function appendFileWithin(root: string, relative: string, content: string): Promise<void>;
/** 统一的安全原子写：父目录逐级校验并在根内创建，目标父目录真实路径必须在根内。 */
export declare function writeFileAtomicWithin(root: string, relative: string, content: string): Promise<void>;
