// @vitest-environment node

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { adminRedirects } from '../../../next.config';

const root = process.cwd();
const at = (...parts: string[]) => join(root, ...parts);

// Ticket 05 (spec 02 story 1): the DB-backed public CMS, newsletter stack and
// dead library modules are removed rather than left dormant.
const RETIRED_PATHS = [
  'src/app/admin/content',
  'src/app/admin/blog',
  'src/app/admin/faqs',
  'src/app/admin/testimonials',
  'src/app/admin/disclaimers',
  'src/app/admin/services',
  'src/app/admin/subscribers',
  'src/app/blog',
  'src/app/newsletter',
  'src/app/unsubscribe',
  'src/app/api/workspace/pages',
  'src/app/api/workspace/blog-categories',
  'src/app/api/workspace/blog-posts',
  'src/app/api/workspace/faqs',
  'src/app/api/workspace/testimonials',
  'src/app/api/workspace/disclaimers',
  'src/app/api/workspace/services',
  'src/app/api/workspace/subscribers',
  'src/app/api/public/testimonials',
  'src/app/api/public/faqs',
  'src/app/api/public/disclaimers',
  'src/app/api/blog',
  'src/app/api/services',
  'src/app/api/newsletter',
  'src/app/api/cron/purge-stale-subscribers',
  'src/lib/newsletter-confirm-token.ts',
  'src/lib/newsletter-confirmation-email.ts',
  'src/lib/newsletter-pending-cleanup.ts',
  'src/lib/newsletter-unsubscribe-token.ts',
  'src/lib/credit-monitoring-providers.ts',
  'src/lib/credit-analysis-report/assemble-report.ts',
  'src/lib/admin-api.ts',
  'src/components/NewsletterSignup.tsx',
];

const PUBLIC_PAGES = [
  'src/app/page.tsx',
  'src/app/about/page.tsx',
  'src/app/how-it-works/page.tsx',
  'src/app/services/page.tsx',
  'src/app/faq/page.tsx',
  'src/app/contact/page.tsx',
  'src/app/privacy/page.tsx',
  'src/app/terms/page.tsx',
  'src/app/compliance/page.tsx',
];

describe('public CMS retirement', () => {
  it.each(RETIRED_PATHS)('has removed %s', (path) => {
    expect(existsSync(at(path))).toBe(false);
  });

  it('keeps the lead types /workspace/leads needs in src/lib/leads-types.ts', () => {
    const leadsPage = readFileSync(at('src/app/workspace/leads/page.tsx'), 'utf8');
    expect(leadsPage).toContain("from '@/lib/leads-types'");
    expect(existsSync(at('src/lib/leads-types.ts'))).toBe(true);
  });

  it.each(PUBLIC_PAGES)('%s renders static content with no DB or CMS fetch', (path) => {
    const source = readFileSync(at(path), 'utf8');
    expect(source).not.toMatch(/from ['"]@\/db/);
    expect(source).not.toMatch(/getTestimonials|getFAQs|getDisclaimers|getServices/);
    expect(source).not.toMatch(/export default async function/);
  });

  it('drops the newsletter signup from the footer and the blog link from the header', () => {
    expect(readFileSync(at('src/components/Footer.tsx'), 'utf8')).not.toMatch(/NewsletterSignup/);
    expect(readFileSync(at('src/components/Header.tsx'), 'utf8')).not.toMatch(/['"]\/blog['"]/);
  });

  it('removes the public CMS fetchers from src/lib/api.ts', () => {
    const source = readFileSync(at('src/lib/api.ts'), 'utf8');
    expect(source).not.toMatch(/public\/(testimonials|faqs|disclaimers)/);
  });
});

describe('/admin consolidation into /workspace/settings', () => {
  it('has no physical /admin route tree left', () => {
    expect(existsSync(at('src/app/admin'))).toBe(false);
  });

  it.each([
    ['/admin', '/workspace/settings'],
    ['/admin/settings', '/workspace/settings'],
    ['/admin/team', '/workspace/settings/team'],
    ['/admin/letter-library', '/workspace/settings/letter-library'],
    ['/admin/email-templates', '/workspace/settings/email-templates'],
    ['/admin/fee-schedules', '/workspace/settings/fee-schedules'],
  ])('redirects %s to %s', (source, destination) => {
    const match = adminRedirects().find((redirect) => redirect.source === source);
    expect(match?.destination).toBe(destination);
  });

  it('sends any other retired /admin path to /workspace/settings', () => {
    const redirects = adminRedirects();
    const catchAll = redirects.find((redirect) => redirect.source === '/admin/:path*');
    expect(catchAll?.destination).toBe('/workspace/settings');
    // The catch-all must come last so explicit mappings (and moved casework routes) win.
    expect(redirects.at(-1)).toBe(catchAll);
  });

  it('keeps redirecting moved casework routes to /workspace', () => {
    const clients = adminRedirects().find((redirect) => redirect.source === '/admin/clients/:path*');
    expect(clients?.destination).toBe('/workspace/clients/:path*');
  });

  it.each([
    'src/app/workspace/settings/page.tsx',
    'src/app/workspace/settings/layout.tsx',
    'src/app/workspace/settings/team/page.tsx',
    'src/app/workspace/settings/letter-library/page.tsx',
    'src/app/workspace/settings/email-templates/page.tsx',
    'src/app/workspace/settings/fee-schedules/page.tsx',
  ])('serves %s', (path) => {
    expect(existsSync(at(path))).toBe(true);
  });
});
