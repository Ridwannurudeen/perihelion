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
