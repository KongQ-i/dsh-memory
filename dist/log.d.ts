export interface PluginLogger {
    readonly path: string;
    debug(message: string, data?: unknown): void;
    info(message: string, data?: unknown): void;
    warn(message: string, data?: unknown): void;
    error(message: string, data?: unknown): void;
}
export declare function createLogger(root: string): PluginLogger;
