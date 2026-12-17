/** 面板星图的单颗星：一条记忆的最小视图。 */
export interface MemoryStarView {
    readonly id: string;
    readonly topic: string;
    readonly summary: string;
    readonly zone: string;
    readonly tags: readonly string[];
    readonly pin: boolean;
    readonly confidence: string;
    readonly rep: number;
    readonly createdAt: string;
    readonly lastReinforcedAt: string;
}
export interface IndexStatus {
    readonly ok: boolean;
    readonly root: string;
    readonly indexPath: string;
    readonly indexExists: boolean;
    readonly rows: number;
    readonly hot: number;
    readonly faded: number;
    readonly pinned: number;
    readonly newestReinforcedAt: string | null;
    readonly generatedAt: string;
    /** 逐条记忆的精简视图，按创建时间升序。 */
    readonly entries: readonly MemoryStarView[];
    /** 失败类别的简短说明，不含文件内容。 */
    readonly problem?: string;
}
export declare function readIndexStatus(root: string, read?: (path: string) => Promise<string>, now?: () => Date): Promise<IndexStatus>;
export declare function refusedStatus(root: string, problems: readonly string[]): IndexStatus;
