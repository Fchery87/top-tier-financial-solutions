import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';
import { REPORT_CSP } from '@/lib/report-csp';

const logServerEventMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/server-logger', () => ({ logServerEvent: logServerEventMock }));

describe('proxy security headers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('rewrites legacy admin API requests to the workspace namespace with deprecation metadata', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-09T12:00:00.000Z'));

    const response = proxy(new NextRequest('https://example.com/api/admin/clients?limit=10'));

    expect(response.headers.get('x-middleware-rewrite')).toBe('https://example.com/api/workspace/clients?limit=10');
    expect(response.headers.get('Deprecation')).toBe('true');
    expect(response.headers.get('Sunset')).toBe('Fri, 07 Nov 2026 00:00:00 GMT');
    expect(response.headers.get('Link')).toBe('</api/workspace/clients?limit=10>; rel="successor-version"');
    expect(response.headers.get('x-middleware-request-x-api-namespace')).toBe('legacy-admin');
  });

  it('does not add deprecation metadata to canonical workspace API requests', () => {
    const response = proxy(new NextRequest('https://example.com/api/workspace/clients?limit=10'));

    expect(response.headers.get('Deprecation')).toBeNull();
    expect(response.headers.get('Sunset')).toBeNull();
    expect(response.headers.get('Link')).toBeNull();
  });

  it('returns a generic 410 response for legacy API requests after the sunset', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-07T00:00:00.000Z'));

    const response = proxy(new NextRequest('https://example.com/api/admin/clients'));

    expect(response.status).toBe(410);
    await expect(response.json()).resolves.toEqual({ error: 'API endpoint retired' });
    expect(response.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/i);
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
  });

  it('allows Next development runtime connections', () => {
    vi.stubEnv('NODE_ENV', 'development');

    const response = proxy(new NextRequest('http://localhost/admin/messages'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(csp).toContain("'unsafe-eval'");
    expect(csp).toContain('ws:');
    expect(csp).toContain('http://localhost:*');
    expect(csp).toContain('http://127.0.0.1:*');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('keeps production CSP strict', () => {
    vi.stubEnv('NODE_ENV', 'production');

    const response = proxy(new NextRequest('https://example.com/admin/messages'));
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain('http://localhost:*');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it.each([
    '/api/workspace/clients/client-1/audit-report',
    '/api/portal/audit-report/view',
  ])('sends exactly the strict report CSP for the report HTML API %s', (path) => {
    const response = proxy(new NextRequest(`https://example.com${path}`));

    expect(response.headers.get('Content-Security-Policy')).toBe(REPORT_CSP);
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it.each([
    '/api/portal/audit-report/vie%77',
    '/api/workspace/clients/c1/audit%2Dreport',
  ])('sends the strict report CSP for the percent-encoded report path %s', (path) => {
    const response = proxy(new NextRequest(`https://example.com${path}`));

    expect(response.headers.get('Content-Security-Policy')).toBe(REPORT_CSP);
  });

  it('falls back to the raw path without throwing on a malformed escape', () => {
    const csp = proxy(new NextRequest('https://example.com/api/portal/audit-report/view%E0%A4%A')).headers.get('Content-Security-Policy') ?? '';

    expect(csp).not.toBe(REPORT_CSP);
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
  });

  it.each([
    '/portal/audit-report',
    '/workspace/clients/client-1/audit-report',
    '/api/workspace/clients/client-1/audit-report/extra',
    '/api/portal/audit-report',
  ])('keeps the app CSP (scripts allowed) for %s', (path) => {
    const csp = proxy(new NextRequest(`https://example.com${path}`)).headers.get('Content-Security-Policy') ?? '';

    expect(csp).not.toBe(REPORT_CSP);
    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
  });

  it('generates and forwards a request identifier instead of trusting client input', () => {
    const response = proxy(new NextRequest('https://example.com/admin/messages', {
      headers: { 'x-request-id': 'client-controlled-id' },
    }));
    const requestId = response.headers.get('x-request-id');

    expect(requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(requestId).not.toBe('client-controlled-id');
    expect(response.headers.get('x-middleware-request-x-request-id')).toBe(requestId);
    expect(response.headers.get('x-middleware-override-headers')).toContain('x-request-id');
  });
});

describe('proxy framing and HTTPS redirects', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    '/api/workspace/clients/client-1/audit-report',
    '/api/portal/audit-report/view',
  ])('lets same-origin pages frame the report HTML API %s', (path) => {
    const response = proxy(new NextRequest(`https://example.com${path}`));
    expect(response.headers.get('X-Frame-Options')).toBe('SAMEORIGIN');
  });

  it.each([
    '/workspace/clients/client-1/audit-report',
    '/portal/audit-report',
    '/api/portal/audit-report',
    '/api/workspace/clients/client-1/audit-reports',
    '/api/workspace/audit-reports/r1/release',
    '/workspace/notes?q=/audit-report',
    '/evil/audit-report-lookalike',
  ])('does not let anything frame %s (exact report paths only)', (path) => {
    const response = proxy(new NextRequest(`https://example.com${path}`));
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  });

  it('redirects HTTP to HTTPS on the configured app host, never the request Host header', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.toptier.example');
    const response = proxy(new NextRequest('http://evil.example/workspace?tab=1', {
      headers: { 'x-forwarded-proto': 'http', host: 'evil.example' },
    }));
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('https://app.toptier.example/workspace?tab=1');
  });

  it('does not redirect at all when no app URL is configured', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    const response = proxy(new NextRequest('http://evil.example/workspace', {
      headers: { 'x-forwarded-proto': 'http', host: 'evil.example' },
    }));
    expect(response.status).not.toBe(301);
    expect(response.headers.get('location')).toBeNull();
  });
});

describe('proxy missing app URL warning', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    logServerEventMock.mockClear();
  });

  const request = () => new NextRequest('https://example.com/workspace');

  it('warns once per process in production when NEXT_PUBLIC_APP_URL is unset', async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    const { proxy: freshProxy } = await import('@/proxy');
    freshProxy(request());
    freshProxy(request());
    const warnings = logServerEventMock.mock.calls.filter(([event]) => event.event === 'server.proxy.app_url_missing');
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toMatchObject({ level: 'warn' });
  });

  it('does not warn when the app URL is configured or outside production', async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.toptier.example');
    const prod = await import('@/proxy');
    prod.proxy(request());
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'test');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    const dev = await import('@/proxy');
    dev.proxy(request());
    expect(logServerEventMock).not.toHaveBeenCalled();
  });
});
