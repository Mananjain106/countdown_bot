function timestamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `[${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}]`;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

export const logger = {
  log(message: string): void {
    console.log(`${timestamp()} ${message}`);
  },
  warn(message: string, error?: unknown): void {
    const suffix = error === undefined ? '' : `\n${errorText(error)}`;
    console.warn(`${timestamp()} WARN ${message}${suffix}`);
  },
  error(message: string, error?: unknown): void {
    const suffix = error === undefined ? '' : `\n${errorText(error)}`;
    console.error(`${timestamp()} ERROR ${message}${suffix}`);
  },
};
