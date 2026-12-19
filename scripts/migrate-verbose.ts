/**
 * Applies pending Drizzle migrations like `npm run db:migrate`, but prints the Postgres error when one fails.
 *
 * `drizzle-kit migrate` can exit 1 without printing the failing statement's error. This uses drizzle-orm's
 * migrator, which reads the same `drizzle/` journal and records rows in the same `drizzle.__drizzle_migrations`
 * table. All pending migrations run in one transaction, so a failure leaves the database unchanged.
 *
 *   npm run db:migrate:verbose
 */
import { config } from 'dotenv';
import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { migrate } from 'drizzle-orm/neon-serverless/migrator';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const before = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`,
    ).catch(() => ({ rows: [{ n: 0 }] }));
    await migrate(drizzle(pool), { migrationsFolder: 'drizzle' });
    const after = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`);
    console.log(`Migrations applied: ${after.rows[0].n - before.rows[0].n} (recorded total ${after.rows[0].n}).`);
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  const failure = error as { query?: string; cause?: { code?: string; message?: string } };
  // DETAIL is deliberately not printed: for constraint violations it carries row values (client PII).
  const cause = failure.cause ?? (error as { code?: string; message?: string });
  console.error(`Migration failed (nothing was applied): ${cause.code ?? ''} ${cause.message ?? 'unknown error'}`.trim());
  if (failure.query) console.error(`statement: ${failure.query.trim().slice(0, 400)}`);
  process.exitCode = 1;
});
