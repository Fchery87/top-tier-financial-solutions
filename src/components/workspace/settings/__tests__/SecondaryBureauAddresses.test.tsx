import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { SecondaryBureauAddresses, type SecondaryBureauAddress } from '@/components/workspace/settings/SecondaryBureauAddresses';

afterEach(cleanup);

const sampleBureaus: SecondaryBureauAddress[] = [
  {
    id: 'lexisnexis',
    name: 'LexisNexis Risk Solutions',
    address: 'LexisNexis Risk Solutions Consumer Center\nP.O. Box 105108\nAtlanta, GA 30348-5108\n',
    phone: '1-888-497-0011',
    online_dispute: 'https://consumer.risk.lexisnexis.com/',
    optOutLetter: true,
  },
  {
    id: 'sagestream',
    name: 'SageStream',
    address: 'SageStream, LLC\nConsumer Support\nP.O. Box 503793\nSan Diego, CA 92150',
    phone: '',
    online_dispute: '   ',
    optOutLetter: false,
  },
  {
    id: 'http-agency',
    name: 'Example HTTP Agency',
    address: 'Example Agency\n123 Main St\nAustin, TX 78701',
    phone: '1-800-555-0100',
    online_dispute: 'http://example.com/dispute',
    optOutLetter: false,
  },
];

describe('SecondaryBureauAddresses', () => {
  it('renders a labelled section with h2 heading, h3 agency names, multi-line addresses, and opt-out states', () => {
    render(<SecondaryBureauAddresses bureaus={sampleBureaus} />);

    const section = screen.getByRole('region', { name: 'Other credit agencies' });
    expect(within(section).getByRole('heading', { level: 2, name: 'Other credit agencies' })).toBeInTheDocument();
    expect(within(section).getByText(/Letters to these agencies use the addresses below/i)).toBeInTheDocument();

    const items = within(section).getAllByRole('listitem');
    expect(items).toHaveLength(3);

    const lexis = within(screen.getByRole('listitem', { name: 'LexisNexis Risk Solutions' }));
    expect(lexis.getByRole('heading', { level: 3, name: 'LexisNexis Risk Solutions' })).toBeInTheDocument();
    const addressEl = lexis.getByText(/P\.O\. Box 105108/);
    expect(addressEl.textContent).toBe('LexisNexis Risk Solutions Consumer Center\nP.O. Box 105108\nAtlanta, GA 30348-5108');
    expect(addressEl).toHaveClass('whitespace-pre-line');
    expect(lexis.getByText('1-888-497-0011')).toBeInTheDocument();
    expect(lexis.getByText('Opt-out letter: available')).toBeInTheDocument();

    const link = lexis.getByRole('link', { name: /Dispute website for LexisNexis Risk Solutions/i });
    expect(link).toHaveAttribute('href', 'https://consumer.risk.lexisnexis.com/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');

    const sage = within(screen.getByRole('listitem', { name: 'SageStream' }));
    expect(sage.getByRole('heading', { level: 3, name: 'SageStream' })).toBeInTheDocument();
    expect(sage.getByText('Opt-out letter: not available yet')).toBeInTheDocument();
    expect(sage.queryByText(/Phone:/i)).toBeNull();
    expect(sage.queryByRole('link')).toBeNull();

    const httpAgency = within(screen.getByRole('listitem', { name: 'Example HTTP Agency' }));
    expect(httpAgency.getByRole('link', { name: /Dispute website for Example HTTP Agency/i }))
      .toHaveAttribute('href', 'http://example.com/dispute');
  });

  it('does not render links for non-http/https or malformed URLs', () => {
    const unsafeBureaus: SecondaryBureauAddress[] = [
      {
        id: 'js-url',
        name: 'JS Agency',
        address: 'JS Agency\nP.O. Box 1\nCity, ST 12345',
        phone: '',
        online_dispute: 'javascript:alert(1)',
        optOutLetter: false,
      },
      {
        id: 'data-url',
        name: 'Data Agency',
        address: 'Data Agency\nP.O. Box 2\nCity, ST 12345',
        phone: '',
        online_dispute: 'data:text/html,<script>alert(1)</script>',
        optOutLetter: false,
      },
      {
        id: 'ftp-url',
        name: 'FTP Agency',
        address: 'FTP Agency\nP.O. Box 3\nCity, ST 12345',
        phone: '',
        online_dispute: 'ftp://example.com/dispute',
        optOutLetter: false,
      },
      {
        id: 'bad-url',
        name: 'Malformed Agency',
        address: 'Malformed Agency\nP.O. Box 4\nCity, ST 12345',
        phone: '',
        online_dispute: 'not a valid url',
        optOutLetter: false,
      },
    ];

    render(<SecondaryBureauAddresses bureaus={unsafeBureaus} />);

    expect(screen.getAllByRole('listitem')).toHaveLength(4);
    expect(screen.queryByRole('link')).toBeNull();
  });
});
