/**
 * 插件自己的调试日志。
 *
 * DSH 的宿主日志拿不到插件内部状态，出问题只能靠猜（今天查「配置为什么没生效」
 * 试了 curl、Slot 树、直接读文件才定位）。这里把关键决策写进
 * `<memory_root>/.debug.log`，一行一条 JSON，超限就砍掉前半段。
 *
 * 日志永远不能影响主流程：所有写入都包在 try 里，失败静默。
 */
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BYTES = 512 * 1024;

export interface PluginLogger {
  readonly path: string;
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

export function createLogger(root: string): PluginLogger {
  const file = join(root, '.debug.log');
  const write = (level: string, message: string, data?: unknown): void => {
    try {
      mkdirSync(root, { recursive: true });
      try {
        if (statSync(file).size > MAX_BYTES) {
          const text = readFileSync(file, 'utf8');
          writeFileSync(file, text.slice(Math.floor(text.length / 2)), 'utf8');
        }
      }
      catch {
        // 文件还不存在，正常
      }
      const line = JSON.stringify({
        at: new Date().toISOString(),
        level,
        message,
        ...(data === undefined ? {} : { data }),
      });
      appendFileSync(file, `${line}\n`, 'utf8');
    }
    catch {
      // 尽力而为：日志写失败不能拖垮插件
    }
  };
  return {
    path: file,
    debug: (message: string, data?: unknown): void => write('debug', message, data),
    info: (message: string, data?: unknown): void => write('info', message, data),
    warn: (message: string, data?: unknown): void => write('warn', message, data),
    error: (message: string, data?: unknown): void => write('error', message, data),
  };
}
