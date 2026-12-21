import { randomUUID } from 'crypto';
import { db } from '../db/client';
import { creditorAddresses } from '../db/schema';

const NOTES = 'Common correspondence address; verify before mailing.';

const SEEDS = [
  {
    normalizedName: 'capital one',
    entityType: 'furnisher' as const,
    street: 'P.O. Box 30285',
    city: 'Salt Lake City',
    state: 'UT',
    zip: '84130',
    notes: NOTES,
  },
  {
    normalizedName: 'midland credit management',
    entityType: 'collector' as const,
    street: 'P.O. Box 939069',
    city: 'San Diego',
    state: 'CA',
    zip: '92193',
    notes: NOTES,
  },
  {
    normalizedName: 'portfolio recovery associates',
    entityType: 'collector' as const,
    street: '120 Corporate Blvd',
    city: 'Norfolk',
    state: 'VA',
    zip: '23502',
    notes: NOTES,
  },
];

async function main() {
  for (const seed of SEEDS) {
    await db.insert(creditorAddresses).values({ id: randomUUID(), ...seed }).onConflictDoNothing();
  }
}

main().catch(() => {
  process.exitCode = 1;
});
