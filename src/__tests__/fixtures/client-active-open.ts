/**
 * Stand-in for `@/lib/client-workspace/client-active` in tests that mock the whole database: the client is
 * never archived, so the archived-client guard stays out of the way. Use it as
 * `vi.mock('@/lib/client-workspace/client-active', () => import('@/__tests__/fixtures/client-active-open'))`.
 */
export const CLIENT_ARCHIVED_CODE = 'CLIENT_ARCHIVED';
export const CLIENT_ARCHIVED_MESSAGE = 'This client is archived.';
export const isClientArchived = async () => false;
export const clientArchivedResponse = async () => null;
