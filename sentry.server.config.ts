import * as Sentry from '@sentry/nextjs';
import { SENTRY_PRIVACY_OPTIONS } from './src/lib/sentry-scrub';

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || 'development',
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.1 : 1.0,
  debug: false,

  // Ignore specific errors that are not important
  ignoreErrors: [
    // Browser extensions
    'chrome-extension://',
    'moz-extension://',
    // Random plugins/extensions
    'top.GLOBALS',
    // Network errors often beyond our control
    'NetworkError',
    'Network request failed',
  ],

  // Release tracking for version management
  release: process.env.npm_package_version,

  // Keep last so nothing above can re-enable collection. @sentry/nextjs 11 has no
  // `sendDefaultPii` option (typecheck rejects it); `dataCollection` inside these options is
  // its replacement and turns off user/IP, cookies, headers, bodies, query strings, DB
  // parameters, GraphQL/AI/MCP payloads and local variables. The hooks scrub events, spans
  // and breadcrumbs.
  ...SENTRY_PRIVACY_OPTIONS,
});
