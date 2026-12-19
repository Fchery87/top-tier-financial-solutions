/**
 * Decides whether a failed migration batch is known to have rolled back.
 *
 * Postgres errors arrive with a `severity` and a five-character SQLSTATE `code`. That means the server answered,
 * so it aborted the transaction. Node socket errors (EPIPE, ECONNRESET) carry `code` but no `severity`, and can
 * happen after the COMMIT landed. SQLSTATE class 08 (connection exception) and 57 (operator intervention, such as a
 * shutdown) can also end the session around the COMMIT. Those cases are reported as unknown.
 */
export interface DatabaseErrorShape {
  code?: unknown;
  severity?: unknown;
}

export function serverRolledBack(error: DatabaseErrorShape | null | undefined): boolean {
  if (!error || typeof error.severity !== 'string' || typeof error.code !== 'string') return false;
  return /^[0-9A-Z]{5}$/.test(error.code) && !/^(08|57)/.test(error.code);
}
