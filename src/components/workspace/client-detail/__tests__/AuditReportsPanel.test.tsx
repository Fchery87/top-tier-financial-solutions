import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditReportsPanel } from '@/components/workspace/client-detail/AuditReportsPanel';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const draft = { id: 'r1', generated_at: '2026-03-01T12:00:00.000Z', release_status: 'draft', released_at: null, service_engagement_id: null, negative_items_count: 3 };
const linkedDraft = { ...draft, id: 'r2', service_engagement_id: 'e1' };
const released = { ...draft, id: 'r3', release_status: 'released', released_at: '2026-03-05T12:00:00.000Z' };
const eng = (id: string) => ({ id, opened_at: '2026-02-01T12:00:00.000Z', status: 'active' });

type Call = [string, RequestInit | undefined];
const calls = () => (global.fetch as ReturnType<typeof vi.fn>).mock.calls as unknown as Call[];

function setup(reports: unknown[], engagements: unknown[] = [], release?: Response) {
  global.fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' && url.endsWith('/release')) return release ?? new Response(JSON.stringify({ status: 'released', services_rendered_event_id: null }), { status: 200 });
    if (init?.method === 'POST') return new Response(JSON.stringify({ id: 'new' }), { status: 201 });
    return new Response(JSON.stringify({ reports, credit_audit_engagements: engagements }), { status: 200 });
  }) as never;
  render(<AuditReportsPanel clientId="c1" />);
}

describe('AuditReportsPanel', () => {
  beforeEach(() => vi.clearAllMocks());

  it('labels drafts and released reports and offers release only for drafts', async () => {
    setup([draft, released]);
    expect(await screen.findByText('Draft — not visible to the client')).toBeInTheDocument();
    expect(screen.getByText(/^Released to client /)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /Release to client/ })).toHaveLength(1);
  });

  it('warns plainly before releasing a draft with no engagement', async () => {
    setup([draft]);
    await userEvent.click(await screen.findByRole('button', { name: /Release to client/ }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Releasing will not start the audit fee because this report is not linked to a Credit Audit engagement');
    expect(calls().some(([, i]) => i?.method === 'POST')).toBe(false);
  });

  it('does not show the warning for a linked draft, and posts the release', async () => {
    setup([linkedDraft]);
    await userEvent.click(await screen.findByRole('button', { name: /Release to client/ }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).not.toHaveTextContent('will not start the audit fee');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Release' }));
    await waitFor(() => expect(calls().some(([u, i]) => i?.method === 'POST' && u === '/api/workspace/audit-reports/r2/release')).toBe(true));
  });

  it('shows a plain message when already released', async () => {
    setup([draft], [], new Response(JSON.stringify({ code: 'ALREADY_RELEASED', error: 'x' }), { status: 409 }));
    await userEvent.click(await screen.findByRole('button', { name: /Release to client/ }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Release' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already released');
  });
});

describe('SaveAuditDraftDialog via panel', () => {
  beforeEach(() => vi.clearAllMocks());
  const saveBody = () => JSON.parse(calls().find(([u, i]) => i?.method === 'POST' && u.endsWith('/audit-report'))![1]!.body as string);

  it('sends the engagement automatically when exactly one exists', async () => {
    setup([], [eng('e1')]);
    await userEvent.click(await screen.findByRole('button', { name: 'Save new draft' }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText(/linked to the Credit Audit engagement/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(saveBody()).toEqual({ service_engagement_id: 'e1' }));
  });

  it('asks which engagement when several exist and blocks saving until chosen', async () => {
    setup([], [eng('e1'), eng('e2')]);
    await userEvent.click(await screen.findByRole('button', { name: 'Save new draft' }));
    const dialog = screen.getByRole('dialog');
    const save = await within(dialog).findByRole('button', { name: 'Save draft' });
    expect(save).toBeDisabled();
    await userEvent.selectOptions(within(dialog).getByLabelText('Credit Audit engagement'), 'e2');
    await userEvent.click(save);
    await waitFor(() => expect(saveBody()).toEqual({ service_engagement_id: 'e2' }));
  });

  it('saves without an engagement and says the fee will not start when none exists', async () => {
    setup([], []);
    await userEvent.click(await screen.findByRole('button', { name: 'Save new draft' }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText(/releasing it will not start the audit fee/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save draft' }));
    await waitFor(() => expect(saveBody()).toEqual({}));
  });
});
