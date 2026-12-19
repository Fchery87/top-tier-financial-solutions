/**
 * Renames hand-applied foreign keys to the Drizzle names migration 0068 drops, so `db:migrate` can apply it.
 *
 * Dry run (default) prints the plan. `--apply` performs every rename in one transaction, re-reading the
 * constraints under a lock first. It refuses to apply when any expected constraint is missing or ambiguous.
 * Renaming a constraint changes no behavior. Idempotent: a database that already has the Drizzle names is a no-op.
 *
 *   npx tsx scripts/align-migration-fk-names.ts            # dry run against DATABASE_URL
 *   npx tsx scripts/align-migration-fk-names.ts --apply    # apply (production needs the owner's explicit yes)
 *
 * See docs/DATABASE.md, "Rolling out 0066-0070".
 */
import { config } from 'dotenv';
import { Pool, type PoolClient } from '@neondatabase/serverless';

import {
  MIGRATION_0068_FOREIGN_KEYS,
  planForeignKeyRenames,
  type ActualForeignKey,
} from '../src/lib/migration-fk-alignment';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

const quoteIdent = (value: string) => `"${value.replaceAll('"', '""')}"`;
const qualified = (table: string) => `"public".${quoteIdent(table)}`;

async function readForeignKeys(client: PoolClient, tables: string[]): Promise<ActualForeignKey[]> {
  const result = await client.query<{
    table: string;
    name: string;
    columns: string[];
    referenced_table: string;
    referenced_columns: string[];
  }>(
    `SELECT rel.relname AS table,
            con.conname AS name,
            ARRAY(
              SELECT att.attname::text
              FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
              ORDER BY k.ord
            ) AS columns,
            ref.relname AS referenced_table,
            ARRAY(
              SELECT att.attname::text
              FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = k.attnum
              ORDER BY k.ord
            ) AS referenced_columns
     FROM pg_constraint con
     JOIN pg_class rel ON rel.oid = con.conrelid
     JOIN pg_namespace ns ON ns.oid = rel.relnamespace
     JOIN pg_class ref ON ref.oid = con.confrelid
     JOIN pg_namespace ref_ns ON ref_ns.oid = ref.relnamespace
     WHERE con.contype = 'f' AND ns.nspname = 'public' AND ref_ns.nspname = 'public' AND rel.relname = ANY($1::text[])`,
    [tables],
  );
  return result.rows.map((row) => ({
    table: row.table,
    name: row.name,
    columns: row.columns,
    referencedTable: row.referenced_table,
    referencedColumns: row.referenced_columns,
  }));
}

async function main(): Promise<void> {
  const apply = process.argv.slice(2).includes('--apply');
  const unknown = process.argv.slice(2).filter((argument) => argument !== '--apply');
  if (unknown.length > 0) throw new Error(`Unsupported option: ${unknown.join(' ')}`);
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

  const tables = [...new Set(MIGRATION_0068_FOREIGN_KEYS.map((fk) => fk.table))];
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (apply) {
      // Fail fast instead of queueing behind a long transaction (which would also block writes queued behind us).
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      // Block concurrent DDL and writes on these tables while the plan is re-read and applied.
      await client.query(`LOCK TABLE ${tables.map(qualified).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
    }
    const plan = planForeignKeyRenames(MIGRATION_0068_FOREIGN_KEYS, await readForeignKeys(client, tables));

    for (const name of plan.aligned) console.log(`ok       ${name}`);
    for (const rename of plan.renames) console.log(`rename   ${rename.table}: ${rename.from} -> ${rename.to}`);
    for (const blocker of plan.blockers) console.log(`BLOCKER  ${blocker.name}: ${blocker.reason}`);

    if (plan.blockers.length > 0) {
      await client.query('ROLLBACK');
      console.log('Refusing to continue: resolve the blockers by hand before running db:migrate.');
      process.exitCode = 1;
      return;
    }
    if (!apply || plan.renames.length === 0) {
      await client.query('ROLLBACK');
      console.log(plan.renames.length === 0 ? 'Nothing to rename.' : 'Dry run: re-run with --apply to rename.');
      return;
    }
    for (const rename of plan.renames) {
      await client.query(
        `ALTER TABLE ${qualified(rename.table)} RENAME CONSTRAINT ${quoteIdent(rename.from)} TO ${quoteIdent(rename.to)}`,
      );
    }
    await client.query('COMMIT');
    console.log(`Renamed ${plan.renames.length} constraint(s).`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const cause = error as { code?: string; message?: string };
  console.error(`align-migration-fk-names failed: ${cause.code ?? ''} ${cause.message ?? 'unknown error'}`.trim());
  process.exitCode = 1;
});
