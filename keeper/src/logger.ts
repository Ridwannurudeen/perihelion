import { copyFileSync, renameSync, statSync, truncateSync } from "node:fs";

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

function stamp(): string {
  return new Date().toISOString();
}

export const consoleLogger: Logger = {
  info(message: string): void {
    console.log(`${stamp()} INFO ${message}`);
  },
  warn(message: string): void {
    console.warn(`${stamp()} WARN ${message}`);
  },
  error(message: string): void {
    console.error(`${stamp()} ERROR ${message}`);
  },
};

export interface LogLimit {
  /** The file this process's output is appended to. */
  file: string;
  maxBytes: number;
}

/**
 * Move a log that reached its limit to `<file>.1`, in place of the older one.
 * The log is copied and emptied, not renamed, because the process keeps it open
 * for its output. Node writes to a file at once and nothing else writes to this
 * one, so no line can fall between the copy and the truncation.
 */
export function limitLogSize({ file, maxBytes }: LogLimit, logger: Logger): boolean {
  try {
    if (statSync(file).size < maxBytes) return false;
    copyFileSync(file, `${file}.next`);
    renameSync(`${file}.next`, `${file}.1`);
    truncateSync(file);
  } catch (error) {
    logger.warn(`could not move the full log, so the log keeps growing: ${errorMessage(error)}`);
    return false;
  }
  logger.info(`log limit reached maxBytes=${maxBytes} earlier lines are in ${file}.1`);
  return true;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const record = error as { message?: unknown; code?: unknown };
    if (typeof record.message === "string" && record.message.trim().length > 0) {
      const code = record.code;
      if (
        (typeof code === "number" && Number.isFinite(code)) ||
        (typeof code === "string" && code.trim().length > 0)
      ) {
        return `${record.message} (code ${String(code)})`;
      }
      return record.message;
    }
  }
  return String(error);
}
