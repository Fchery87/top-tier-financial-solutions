import { test, expect, type Page } from '@playwright/test';
import { authState } from './fixtures/auth';
import { installPortalTabFixtures } from './fixtures/routes';

// The seeded portal client (scripts/e2e-seed-users.mjs) has a client file and an active Credit Restoration
// engagement, so Overview and Documents render real server-loaded data. Browser-side fetches use route fixtures.
test.use({ storageState: authState('client') });

const WIDTHS = [
  { name: 'mobile', width: 375, height: 812 },
  { name: 'desktop', width: 1280, height: 900 },
] as const;

const TABS = [
  { path: '/portal', label: 'Overview', ready: (page: Page) => page.getByText('Your engagement', { exact: true }) },
  { path: '/portal/documents', label: 'Documents', ready: (page: Page) => page.getByRole('heading', { level: 1, name: 'Documents' }) },
  { path: '/portal/messages', label: 'Messages', ready: (page: Page) => page.getByText(/Question about my first round of disputes/) },
  { path: '/portal/agreement', label: 'Agreement', ready: (page: Page) => page.getByRole('button', { name: 'Apply my initials' }) },
  { path: '/portal/audit-report', label: 'Audit Report', ready: (page: Page) => page.getByText('Fixture report is not yet available.') },
  { path: '/portal/payment-method', label: 'Billing & Payment', ready: (page: Page) => page.getByRole('heading', { name: 'INV-E2E-0001' }) },
  { path: '/portal/preferences', label: 'Preferences', ready: (page: Page) => page.getByRole('heading', { level: 1, name: 'Preferences' }) },
] as const;

async function expectNoHorizontalScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth, `page is ${scrollWidth}px wide in a ${clientWidth}px viewport`).toBeLessThanOrEqual(clientWidth);
}

for (const viewport of WIDTHS) {
  test.describe(`client portal tabs at ${viewport.width}px (${viewport.name})`, () => {
    test.setTimeout(120000);
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('every tab renders, is marked current, and never scrolls sideways', async ({ page }) => {
      await installPortalTabFixtures(page, 'pending');
      for (const tab of TABS) {
        await page.goto(tab.path, { waitUntil: 'domcontentloaded', timeout: 60000 });
        const nav = page.getByRole('navigation', { name: 'Portal' });
        await expect(nav.getByRole('link', { name: tab.label })).toHaveAttribute('aria-current', 'page');
        await expect(tab.ready(page)).toBeVisible();
        await expectNoHorizontalScroll(page);
      }
    });

    test('Overview loads from the engagement, not legacy client_cases', async ({ page }) => {
      await installPortalTabFixtures(page, 'pending');
      await page.goto('/portal', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await expect(page.getByText('Your engagement', { exact: true })).toBeVisible();
      await expect(page.getByText('Credit restoration', { exact: true }).first()).toBeVisible();
      await expect(page.getByText('Getting started', { exact: true })).toBeVisible();
      await expect(page.getByText('Your portal is being set up')).not.toBeVisible();
      await expectNoHorizontalScroll(page);
    });

    test('the upload modal offers the Social Security card and opens the camera through the file input', async ({ page }) => {
      await installPortalTabFixtures(page, 'pending');
      await page.goto('/portal/documents', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('button', { name: 'Upload' }).first().click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('combobox', { name: 'Document type' }).locator('option[value="ssn_card"]')).toHaveCount(1);
      // Two inputs: the camera one (capture) and a plain file one so phones can still pick a PDF or a gallery photo.
      const photoInput = dialog.getByLabel('Take a photo');
      await expect(photoInput).toHaveAttribute('accept', 'image/*');
      await expect(photoInput).toHaveAttribute('capture', 'environment');
      const fileInput = dialog.getByLabel('Choose a file');
      await expect(fileInput).not.toHaveAttribute('capture', /.*/);
      await expect(fileInput).toHaveAttribute('accept', /application\/pdf/);
      await expectNoHorizontalScroll(page);
    });

    test('a signed agreement inside the Cancellation Window offers Cancel Agreement', async ({ page }) => {
      await installPortalTabFixtures(page, 'signed_in_window');
      await page.goto('/portal/agreement', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await expect(page.getByRole('heading', { name: 'Your right to cancel' })).toBeVisible();
      await page.getByRole('button', { name: 'Cancel Agreement' }).click();
      await expect(page.getByRole('button', { name: 'Yes, cancel my agreement' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Keep my agreement' })).toBeVisible();
      await expectNoHorizontalScroll(page);
    });
  });
}
