import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

export interface RenderedWhere {
  sql: string;
  params: unknown[];
}

/**
 * An in-memory db keyed by table. A test passes `filter` to evaluate the parts of a WHERE clause it cares about, from
 * the rendered SQL and its parameters. Updates are merged into the rows the same filter selects, and recorded.
 * `locks` lists every `FOR ...` read with its table, in order.
 */
export function createTableDb(filter: (table: unknown, rows: Record<string, unknown>[], where: RenderedWhere) => Record<string, unknown>[] = (_table, rows) => rows) {
  const tables = new Map<unknown, Record<string, unknown>[]>();
  const updates: Array<{ table: unknown; values: Record<string, unknown>; rows: Record<string, unknown>[] }> = [];
  const locks: Array<{ table: unknown; strength: string }> = [];
  const dialect = new PgDialect();
  const select = (table: unknown, where?: SQL) => {
    const rows = tables.get(table) ?? [];
    if (!where) return rows;
    const rendered = dialect.sqlToQuery(where);
    return filter(table, rows, { sql: rendered.sql, params: rendered.params });
  };

  const db = {
    select: () => {
      let table: unknown;
      let where: SQL | undefined;
      const chain = {
        from(next: unknown) { table = next; return chain; },
        where(next: SQL) { where = next; return chain; },
        innerJoin: () => chain,
        leftJoin: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        offset: () => chain,
        for(strength: string) { locks.push({ table, strength }); return chain; },
        then(resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) {
          return Promise.resolve(select(table, where).map((row) => ({ ...row }))).then(resolve, reject);
        },
      };
      return chain;
    },
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async (where: SQL) => {
          const rows = select(table, where);
          updates.push({ table, values, rows: rows.map((row) => ({ ...row })) });
          rows.forEach((row) => Object.assign(row, values));
        },
      }),
    }),
    insert: () => ({ values: async () => undefined }),
    transaction: async <T>(callback: (tx: never) => Promise<T>): Promise<T> => callback(db as never),
  };

  return { db, tables, updates, locks };
}
