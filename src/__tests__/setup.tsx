import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

// findBy*/waitFor default to 1s, which flakes under CPU contention.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
});

// Mock Next.js router
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    back: vi.fn(),
    forward: vi.fn(),
    refresh: vi.fn(),
  }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

// Mock next/image
vi.mock('next/image', () => ({
  default: ({ src, alt, ...props }: { src: string; alt: string; [key: string]: unknown }) => {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={alt} {...props} />;
  },
}));

// The ban check is one DB read per request. Suites that fake `@/db/client` script their reads in order, so the
// ban read is faked here (not banned) for every suite. Ban behavior is tested by setting `isUserBanned` per test,
// and the real read in src/lib/__tests__/user-ban.test.ts.
vi.mock('@/lib/user-ban', () => ({ isUserBanned: vi.fn(async () => false) }));

// Same for the closed-account (archived client) check behind the portal session: faked as open for every suite.
// Tests of it set `isPortalAccountClosed` per test, or use `vi.importActual('@/lib/portal-account')`.
vi.mock('@/lib/portal-account', () => ({ isPortalAccountClosed: vi.fn(async () => false) }));
