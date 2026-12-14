/** Largest page size any workspace list route serves. */
export const MAX_PAGE_LIMIT = 100;

export interface Pagination {
  page: number;
  limit: number;
  offset: number;
}

/** A whole number from a query value, or null when it is missing or not a plain integer. */
function parseWholeNumber(raw: string | null): number | null {
  if (raw === null || !/^-?\d+$/.test(raw.trim())) return null;
  const value = Number(raw.trim());
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Reads `page` and `limit` from a list route's query. `limit` is clamped to 1..100 and `page` to at least 1;
 * a value that is not a whole number falls back to the default.
 */
export function parsePagination(searchParams: URLSearchParams, { defaultLimit }: { defaultLimit: number }): Pagination {
  const rawLimit = parseWholeNumber(searchParams.get('limit'));
  const limit = Math.min(MAX_PAGE_LIMIT, Math.max(1, rawLimit ?? defaultLimit));
  const rawPage = parseWholeNumber(searchParams.get('page'));
  const page = Math.max(1, rawPage ?? 1);
  return { page, limit, offset: (page - 1) * limit };
}
