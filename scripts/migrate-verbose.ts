/**
 * Applies pending Drizzle migrations like `npm run db:migrate`, but prints the Postgres error when one fails.
 *
 * `drizzle-kit migrate` can exit 1 without printing the failing statement's error. This uses drizzle-orm's
 * migrator, which reads the same `drizzle/` journal and records rows in the same `drizzle.__drizzle_migrations`
 * table. All pending migrations run in one transaction, so a failure Postgres reports leaves the database unchanged.
 * A dropped connection can hide whether the COMMIT landed, so that case is reported as unknown.
 *
 *   npm run db:migrate:verbose
 */
import { config } from 'dotenv';
import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { migrate } from 'drizzle-orm/neon-serverless/migrator';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

class MigrationError extends Error {
  constructor(readonly original: unknown) {
    super('migration failed');
  }
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const before = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`,
    ).catch(() => ({ rows: [{ n: 0 }] }));
    try {
      await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
    } catch (error) {
      // Only a failure inside migrate() can mean the batch transaction rolled back.
      throw new MigrationError(error);
    }
    const after = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`);
    console.log(`Migrations applied: ${after.rows[0].n - before.rows[0].n} (recorded total ${after.rows[0].n}).`);
  } finally {
    await pool.end();
  }
}

// Postgres sent a SQLSTATE for the failure, so the server rolled the transaction back. Class 08 (connection
// exception) and 57 (operator intervention, e.g. shutdown) can end the session around the COMMIT, so treat them
// like a dropped connection: the outcome is unknown.
function serverRolledBack(code: string | undefined): boolean {
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && !/^(08|57)/.test(code);
}

main().catch((thrown: unknown) => {
  const inMigration = thrown instanceof MigrationError;
  const error = inMigration ? thrown.original : thrown;
  const failure = error as { query?: string; cause?: { code?: string; message?: string } };
  // DETAIL is deliberately not printed: for constraint violations it carries row values (client PII).
  const cause = failure.cause ?? (error as { code?: string; message?: string });
  const summary = `${cause.code ?? ''} ${cause.message ?? 'unknown error'}`.trim();
  const verify = 'check drizzle.__drizzle_migrations before retrying';
  console.error(
    !inMigration
      ? `Migrate step error outside the migration batch; ${verify}: ${summary}`
      : serverRolledBack(cause.code)
        ? `Migration failed (nothing was applied): ${summary}`
        : `Migration outcome unknown (connection lost or no server error code); ${verify}: ${summary}`,
  );
  if (failure.query) console.error(`statement: ${failure.query.trim().slice(0, 400)}`);
  process.exitCode = 1;
});
