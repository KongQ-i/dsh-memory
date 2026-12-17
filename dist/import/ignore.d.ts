export declare const IMPORT_IGNORE_FILE = ".import-ignore.json";
export interface ImportIgnoreList {
    readonly sources: readonly string[];
    readonly topics: readonly string[];
}
export declare const EMPTY_IGNORE_LIST: ImportIgnoreList;
export declare function readImportIgnore(root: string): Promise<ImportIgnoreList>;
export declare function isIgnoredSource(id: string, list: ImportIgnoreList): boolean;
export declare function isIgnoredTopic(topic: string, list: ImportIgnoreList): boolean;
export declare function hasAnyRule(list: ImportIgnoreList): boolean;
