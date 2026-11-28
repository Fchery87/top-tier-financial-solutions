/**
 * Returns the violated constraint name when `error` (or a wrapped cause, up to 3 levels deep)
 * is a Postgres unique violation (23505). Returns an empty string when the driver gave no name,
 * and null when the error is not a unique violation.
 */
export function uniqueViolationConstraint(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: string; constraint?: string; cause?: unknown };
    if (candidate.code === '23505') return candidate.constraint ?? '';
    current = candidate.cause;
  }
  return null;
}
