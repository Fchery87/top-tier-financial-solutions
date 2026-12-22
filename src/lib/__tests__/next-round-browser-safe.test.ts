import { expect, it, vi } from 'vitest';

const databaseLoaded = vi.hoisted(() => vi.fn());
vi.mock('@/db/client', () => {
  databaseLoaded();
  return { db: {} };
});

it('next-round rules load without the database client, because client components import them', async () => {
  await import('@/lib/next-round');
  expect(databaseLoaded).not.toHaveBeenCalled();
});
