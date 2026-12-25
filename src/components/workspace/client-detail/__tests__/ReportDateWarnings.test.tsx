import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ClientHeader } from '@/components/workspace/client-detail/ClientHeader';
import { DeletionChargesPanel } from '@/components/workspace/client-detail/billing/DeletionChargesPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

const WARNING = /may not be checked for deletions/i;

describe('report date warning at upload', () => {
  it('warns while the report date is empty and stops once it is filled', async () => {
    render(<ClientHeader clientId="c1" name="Test Client" hasAnalysis={false} scores={{ transunion: null, experian: null, equifax: null }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Upload Report' }));
    const field = screen.getByLabelText('Report Date (Optional)');
    expect(screen.getByText(WARNING)).toBeInTheDocument();
    expect(field).toHaveAccessibleDescription(WARNING);
    await userEvent.type(field, '2026-12-01');
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
    expect(field).not.toHaveAccessibleDescription();
  });
});

describe('Re-check latest report', () => {
  const panel = (dates: Array<string | null>) => render(
    <DeletionChargesPanel
      clientId="c1" engagementId="e1" charges={[]} onChanged={vi.fn()}
      reports={dates.map((report_date, index) => ({ id: `r${index}`, report_date }))}
    />,
  );
  const button = () => screen.getByRole('button', { name: 'Re-check latest report' });

  it('says to upload a report when there is none', () => {
    panel([]);
    expect(button()).toBeDisabled();
    expect(button()).toHaveAccessibleDescription('Upload a credit report to check for deletions.');
  });

  it('says why when no report has a date', () => {
    panel([null, null]);
    expect(button()).toBeDisabled();
    expect(button()).toHaveAccessibleDescription(/no report has a report date/i);
    expect(button()).toHaveAccessibleDescription(/upload a newer report with its date/i);
  });

  it('names the reports it skips while still checking the dated ones', () => {
    panel(['2026-12-01T00:00:00.000Z', null]);
    expect(button()).toBeEnabled();
    expect(button()).toHaveAccessibleDescription('1 report has no report date and is not checked for deletions.');
  });

  it('says nothing when every report is dated', () => {
    panel(['2026-12-01T00:00:00.000Z']);
    expect(button()).not.toHaveAccessibleDescription();
  });
});
