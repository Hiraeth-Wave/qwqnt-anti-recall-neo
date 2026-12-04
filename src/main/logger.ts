import fs from 'node:fs';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LoggerSettings {
  level: LogLevel;
  toFile: boolean;
  maxFileSizeMB: number;
}

export interface Logger {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  configure: (settings: Partial<LoggerSettings>) => void;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const LEVEL_LABEL: Record<LogLevel, string> = { debug: 'DBG', info: 'INF', warn: 'WRN', error: 'ERR' };
const LEVEL_COLOR: Record<LogLevel, string> = {
  debug: '\x1B[90m',
  info: '\x1B[32m',
  warn: '\x1B[33m',
  error: '\x1B[31m',
};

function formatArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function formatConsoleTime(date: Date): string {
  const pad = (value: number, length = 2): string => String(value).padStart(length, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

export function createLogger(filePath: string, settings?: Partial<LoggerSettings>): Logger {
  let level = settings?.level ?? 'info';
  let toFile = settings?.toFile ?? true;
  let maxFileSizeMB = settings?.maxFileSizeMB ?? 5;

  const write = (messageLevel: LogLevel, args: unknown[]): void => {
    if (LEVEL_WEIGHT[messageLevel] < LEVEL_WEIGHT[level]) return;

    const now = new Date();
    const consoleMethod =
      messageLevel === 'debug'
        ? console.debug
        : messageLevel === 'warn'
          ? console.warn
          : messageLevel === 'error'
            ? console.error
            : console.log;
    consoleMethod(
      `${LEVEL_COLOR[messageLevel]}%s\x1B[0m`,
      `[${formatConsoleTime(now)} ${LEVEL_LABEL[messageLevel]}] [Anti-Recall-Neo]`,
      ...args,
    );

    if (!toFile) return;
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).size >= maxFileSizeMB * 1024 * 1024) {
        fs.renameSync(filePath, `${filePath}.old`);
      }
      const line = `${now.toISOString()} [${LEVEL_LABEL[messageLevel]}] [Anti-Recall-Neo] ${args.map(formatArg).join(' ')}\n`;
      fs.appendFileSync(filePath, line, 'utf-8');
    } catch {
      // ignore file logging errors
    }
  };

  return {
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    configure(next) {
      if (next.level) level = next.level;
      if (next.toFile != null) toFile = next.toFile;
      if (next.maxFileSizeMB != null) maxFileSizeMB = next.maxFileSizeMB;
    },
  };
}
