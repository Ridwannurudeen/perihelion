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
  return String(error);
}
