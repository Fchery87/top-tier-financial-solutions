import type { NextConfig } from 'next';
import { withSentryConfig } from '@sentry/nextjs/config';

// Casework routes moved from /admin/* to /workspace/* in a prior restructuring task.
const MOVED_TO_WORKSPACE = [
  'clients', 'agreements', 'messages', 'billing',
  'disputes', 'results', 'compliance',
  'tasks', 'leads', 'bookings',
];

// Configuration routes consolidated from /admin/* into /workspace/settings/*
// (ticket 05, ADR 0010). Anything else under /admin was the retired public CMS
// and falls through to the settings home.
const MOVED_TO_SETTINGS: Record<string, string> = {
  settings: '/workspace/settings',
  team: '/workspace/settings/team',
  'letter-library': '/workspace/settings/letter-library',
  'email-templates': '/workspace/settings/email-templates',
  'fee-schedules': '/workspace/settings/fee-schedules',
};

type Redirect = { source: string; destination: string; permanent: boolean };

/** Every /admin redirect, most specific first; the /admin/:path* catch-all is last. */
export function adminRedirects(): Redirect[] {
  return [
    ...MOVED_TO_WORKSPACE.flatMap((s) => [
      { source: `/admin/${s}`, destination: `/workspace/${s}`, permanent: true },
      { source: `/admin/${s}/:path*`, destination: `/workspace/${s}/:path*`, permanent: true },
    ]),
    ...Object.entries(MOVED_TO_SETTINGS).flatMap(([segment, destination]) => [
      { source: `/admin/${segment}`, destination, permanent: true },
      { source: `/admin/${segment}/:path*`, destination, permanent: true },
    ]),
    { source: '/admin', destination: '/workspace/settings', permanent: true },
    { source: '/admin/:path*', destination: '/workspace/settings', permanent: true },
  ];
}

const nextConfig: NextConfig = {
  // Image Optimization
  images: {
    formats: ['image/avif', 'image/webp'],
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    minimumCacheTTL: 60 * 60 * 24 * 30, // 30 days
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**.cal.com',
      },
    ],
  },

  // Compression
  compress: true,

  // Power optimizations
  poweredByHeader: false,

  // Strict mode for better debugging
  reactStrictMode: true,

  // Experimental features for performance
  experimental: {
    optimizePackageImports: ['lucide-react', 'framer-motion'],
  },

  // Keep Turbopack scoped to this app when parent directories also contain lockfiles.
  turbopack: {
    root: process.cwd(),
  },

  // Server external packages - keep these out of the bundle
  serverExternalPackages: ['pdf-parse', 'canvas', '@napi-rs/canvas'],

  // Headers for public assets. Do not override JS/CSS caching: Next.js/Turbopack
  // need their own revalidation headers for dev chunks, HMR, and RSC payloads.
  headers: async () => {
    const revalidatingPublicAssetCache = 'public, max-age=86400, stale-while-revalidate=604800';

    return [
      {
        source: '/:all*(svg|jpg|jpeg|png|gif|ico|webp|avif)',
        headers: [
          {
            key: 'Cache-Control',
            value: revalidatingPublicAssetCache,
          },
        ],
      },
      {
        source: '/:all*(woff|woff2|ttf|otf|eot)',
        headers: [
          {
            key: 'Cache-Control',
            value: revalidatingPublicAssetCache,
          },
        ],
      },
    ];
  },

  // /admin no longer exists as a route tree: every bookmark resolves to its
  // /workspace or /workspace/settings home. Redirects run before proxy.ts.
  redirects: async () => adminRedirects(),
};

export default withSentryConfig(nextConfig, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  silent: !process.env.CI,
});
