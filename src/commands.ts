export type Command =
  | { type: 'spawn' }
  | { type: 'go'; count: number }
  | { type: 'stop' }
  | { type: 'leave' };

/**
 * Parse a normal text message into a bot command.
 * Commands are case-insensitive and allow extra spaces.
 * Returns null for unrelated messages.
 */
export function parseCommand(content: string): Command | null {
  const normalized = content.trim().replace(/\s+/g, ' ').toLowerCase();

  if (normalized === '.spawn') return { type: 'spawn' };
  if (normalized === 'stop') return { type: 'stop' };
  if (normalized === 'leave') return { type: 'leave' };

  const goMatch = /^go (-?\d+)$/.exec(normalized);
  if (goMatch) {
    return { type: 'go', count: Number(goMatch[1]) };
  }

  return null;
}

export function isValidCount(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 60;
}
