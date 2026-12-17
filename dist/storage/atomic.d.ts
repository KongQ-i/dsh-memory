import { open, rename, unlink } from 'node:fs/promises';
export interface AtomicWriteDeps {
    readonly open: typeof open;
    readonly rename: typeof rename;
    readonly unlink: typeof unlink;
    readonly randomId: () => string;
}
export declare function writeFileAtomic(target: string, content: string, overrides?: Partial<AtomicWriteDeps>): Promise<void>;
