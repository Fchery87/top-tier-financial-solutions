import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { resolveApiWorkspaceNamespace } from '@/lib/api-workspace-namespace';
import { logServerEvent } from '@/lib/server-logger';
import { REPORT_CSP, isReportHtmlPath } from '@/lib/report-csp';

let warnedMissingAppUrl = false;

/** Warns once per process that production has no app URL, so the HTTP-to-HTTPS redirect is silently off. */
function warnMissingAppUrlOnce(): void {
  if (warnedMissingAppUrl) return;
  warnedMissingAppUrl = true;
  logServerEvent({
    level: 'warn',
    event: 'server.proxy.app_url_missing',
    metadata: { reason: 'NEXT_PUBLIC_APP_URL is unset or invalid, so the HTTP to HTTPS redirect is disabled' },
  });
}

/** The host (and port) of NEXT_PUBLIC_APP_URL, or null when it is unset, invalid or local. */
function configuredAppHost(): string | null {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (!configured) return null;
  try {
    const { host, hostname } = new URL(configured);
    return hostname === 'localhost' || hostname === '127.0.0.1' ? null : host;
  } catch {
    return null;
  }
}

export function proxy(request: NextRequest) {
  const requestId = crypto.randomUUID();
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.set('x-request-id', requestId);
  const isDevelopment = process.env.NODE_ENV === 'development';

  // Report HTML API responses get the strict script-less CSP. Next writes proxy headers before the route
  // handler runs and never overrides them, so a route-level CSP would be dropped. Do not use includes('/audit-report'):
  // it also matches the pages that embed the report and need scripts.
  const isReportHtmlRoute = isReportHtmlPath(request.nextUrl.pathname);
  // Only those exact report API paths are embedded in a same-origin iframe; every other response refuses framing.
  const isAuditReportRoute = isReportHtmlRoute;
  const scriptSrc = [
    "'self'",
    "'unsafe-inline'",
    ...(isDevelopment ? ["'unsafe-eval'"] : []),
    'https://www.googletagmanager.com',
    'https://www.google-analytics.com',
    'https://plausible.io',
    'https://app.cal.com',
  ].join(' ');
  const connectSrc = [
    "'self'",
    ...(isDevelopment ? ['ws:', 'http://localhost:*', 'http://127.0.0.1:*'] : []),
    'https://www.google-analytics.com',
    'https://plausible.io',
    'https://api.cal.com',
    'https://*.cal.com',
  ].join(' ');

  // Security Headers
  const securityHeaders = {
    // HTTPS Strict Transport Security - force HTTPS for 1 year
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
    // Prevent clickjacking - allow same-origin for audit report iframe
    'X-Frame-Options': isAuditReportRoute ? 'SAMEORIGIN' : 'DENY',
    // Prevent MIME type sniffing
    'X-Content-Type-Options': 'nosniff',
    // XSS Protection
    'X-XSS-Protection': '1; mode=block',
    // Referrer Policy
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // Permissions Policy
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    // Content Security Policy
    'Content-Security-Policy': isReportHtmlRoute ? REPORT_CSP : [
      "default-src 'self'",
      `script-src ${scriptSrc}`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: https: blob:",
      `connect-src ${connectSrc}`,
      "frame-src 'self' https://app.cal.com https://*.cal.com",
      // Allow same-origin framing for audit report, deny for everything else
      isAuditReportRoute ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
    ].join('; '),
  };

  const applyResponseHeaders = (response: NextResponse) => {
    response.headers.set('x-request-id', requestId);
    Object.entries(securityHeaders).forEach(([key, value]) => {
      response.headers.set(key, value);
    });
    return response;
  };

  const namespaceResolution = resolveApiWorkspaceNamespace({
    pathname: request.nextUrl.pathname,
    search: request.nextUrl.search,
    now: new Date(),
  });

  if (namespaceResolution.kind === 'gone') {
    return applyResponseHeaders(NextResponse.json({ error: 'API endpoint retired' }, { status: 410 }));
  }

  if (namespaceResolution.kind === 'rewrite') {
    forwardedHeaders.set('x-api-namespace', 'legacy-admin');
    const rewriteUrl = new URL(namespaceResolution.destination, request.url);
    const response = applyResponseHeaders(NextResponse.rewrite(rewriteUrl, {
      request: { headers: forwardedHeaders },
    }));
    response.headers.set('Deprecation', 'true');
    response.headers.set('Sunset', namespaceResolution.sunset);
    response.headers.set('Link', `<${namespaceResolution.destination}>; rel="successor-version"`);
    return response;
  }

  const response = applyResponseHeaders(NextResponse.next({
    request: { headers: forwardedHeaders },
  }));

  // Redirect HTTP to HTTPS in production, always to the configured app host. The request's Host header is
  // attacker-controlled and is never used to build the redirect (open redirect / host header injection).
  const proto = request.headers.get('x-forwarded-proto');
  const appHost = configuredAppHost();
  if (process.env.NODE_ENV === 'production' && !appHost) warnMissingAppUrlOnce();

  if (process.env.NODE_ENV === 'production' && proto === 'http' && appHost) {
    const redirect = NextResponse.redirect(
      `https://${appHost}${request.nextUrl.pathname}${request.nextUrl.search}`,
      301
    );
    redirect.headers.set('x-request-id', requestId);
    return redirect;
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public folder
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
