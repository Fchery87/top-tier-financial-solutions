import { readFileSync } from 'fs';
import path from 'path';
import { load as loadYaml } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import CreditorAddressesPage from '@/app/workspace/settings/creditor-addresses/page';
import { SECONDARY_BUREAU_IDS } from '@/lib/typed-dispute-items';

type YamlConfig = {
  bureaus: Record<string, { name: string; address: string; phone: string; online_dispute: string; opt_out_letter?: boolean }>;
};

const yamlConfig = loadYaml(
  readFileSync(path.join(process.cwd(), 'config', 'dispute-strategies.yaml'), 'utf8'),
) as YamlConfig;

const originalFetch = global.fetch;

beforeEach(() => {
  global.fetch = vi.fn(async () => new Response(JSON.stringify({ addresses: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })) as typeof fetch;
});

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('/workspace/settings/creditor-addresses page', () => {
  it('renders all 7 secondary credit agencies from config/dispute-strategies.yaml under the CreditorAddressBook h1', async () => {
    render(<CreditorAddressesPage />);

    // Let CreditorAddressBook finish its initial fetch cleanly.
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());

    const h1Headings = screen.getAllByRole('heading', { level: 1 });
    expect(h1Headings).toHaveLength(1);
    expect(h1Headings[0]).toHaveTextContent('Creditor & Collector Address Book');

    const section = screen.getByRole('region', { name: 'Other credit agencies' });
    expect(within(section).getByRole('heading', { level: 2, name: 'Other credit agencies' })).toBeInTheDocument();

    const items = within(section).getAllByRole('listitem');
    expect(items).toHaveLength(7);
    expect(SECONDARY_BUREAU_IDS).toHaveLength(7);

    for (const id of SECONDARY_BUREAU_IDS) {
      const configured = yamlConfig.bureaus[id];
      expect(configured).toBeDefined();
      const expectedAddress = configured.address.trim();
      expect(expectedAddress.length).toBeGreaterThan(0);

      const item = within(section).getByRole('listitem', { name: configured.name });
      expect(within(item).getByRole('heading', { level: 3, name: configured.name })).toBeInTheDocument();

      const addressNode = within(item).getByText((_, element) => element?.tagName === 'P' && element.textContent === expectedAddress);
      expect(addressNode).toHaveClass('whitespace-pre-line');

      const expectedOptOut = configured.opt_out_letter === true
        ? 'Opt-out letter: available'
        : 'Opt-out letter: not available yet';
      expect(within(item).getByText(expectedOptOut)).toBeInTheDocument();
    }
  });
});
