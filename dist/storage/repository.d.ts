import type { Hit, IndexEntry, MemoryBody } from '../contracts.js';
import type { MemoryRepository } from '../adapters/ports.js';
export declare function readIndex(root: string): Promise<readonly IndexEntry[]>;
export declare function readEntry(root: string, id: string): Promise<MemoryBody | null>;
export declare function appendHit(root: string, hit: Hit): Promise<void>;
export declare function createMemoryRepository(root: string): MemoryRepository;
