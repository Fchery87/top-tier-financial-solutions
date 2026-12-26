import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LetterStudio } from '@/components/workspace/disputes/LetterStudio';

describe('LetterStudio', () => {
  beforeEach(() => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/letter')) {
        return new Response(JSON.stringify({
          content: 'Original letter',
          current_revision: 1,
          immutable_reason: null,
          lint: { findings: [], blocked: false },
          library: { name: 'Verification strategy', methodology: 'factual', rationale: { rationale: ['Matches the reason code.'] } },
          revisions: [{ id: 'revision-1', revision: 1, source: 'generated', tone_label: null, warnings_acknowledged: false, created_by: 'admin-1', created_at: '2026-08-02T00:00:00.000Z', content: 'Original letter' }],
        }), { status: 200 });
      }
      if (url.endsWith('/lint')) return new Response(JSON.stringify({ findings: [], blocked: false }), { status: 200 });
      return new Response(JSON.stringify({ revision: 2, content: 'Updated letter', letter: 'Updated letter', findings: [] }), { status: 200 });
    }) as typeof fetch;
  });

  it('loads aggregate state, shows attribution, and saves edits', async () => {
    render(<LetterStudio disputeId="dispute-1" initialLetter="Original letter" />);

    expect(await screen.findByText('Verification strategy')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download PDF Packet' })).toBeEnabled();
    const textarea = screen.getByRole('textbox', { name: 'Dispute letter content' });
    fireEvent.change(textarea, { target: { value: 'Updated letter' } });
    expect(screen.getByRole('button', { name: 'Download PDF Packet' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /save letter/i }));

    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/workspace/disputes/dispute-1/letter', expect.objectContaining({ method: 'PUT' })));
  });

  it('autosaves dirty edits when focus leaves the studio', async () => {
    render(
      <>
        <LetterStudio disputeId="dispute-1" initialLetter="Original letter" />
        <button type="button">Outside studio</button>
      </>,
    );

    const textarea = await screen.findByRole('textbox', { name: 'Dispute letter content' });
    fireEvent.change(textarea, { target: { value: 'Autosaved letter' } });
    screen.getByRole('button', { name: 'Outside studio' }).focus();
    fireEvent.blur(textarea);

    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(
      '/api/workspace/disputes/dispute-1/letter',
      expect.objectContaining({ method: 'PUT', body: expect.stringContaining('Autosaved letter') }),
    ));
  });

  it('renders the server immutable banner and disables editing', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({
      content: 'Sent letter', current_revision: 1, immutable_reason: 'This dispute has been sent and its letter is immutable.', lint: { findings: [] }, revisions: [], library: null,
    }), { status: 200 })) as typeof fetch;
    render(<LetterStudio disputeId="dispute-2" initialLetter="Sent letter" />);

    expect(await screen.findByText(/has been sent and its letter is immutable/i)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Dispute letter content' })).toBeDisabled();
  });

  it('explains a current letter that cannot be read, allows a replacement or restore, and never autosaves one', async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/letter')
      ? new Response(JSON.stringify({
        content: null, content_unreadable: true, current_revision: 2, immutable_reason: null, lint: { findings: [], blocked: false }, library: null,
        revisions: [{ id: 'rev-1', revision: 1, source: 'generated', tone_label: null, warnings_acknowledged: false, created_by: 'admin-1', created_at: '2026-08-02T00:00:00.000Z', content: 'Earlier letter', content_unreadable: false }],
      }), { status: 200 })
      : new Response(JSON.stringify({ findings: [] }), { status: 200 })) as typeof fetch;
    render(<><LetterStudio disputeId="dispute-4" initialLetter={null} /><button type="button">Outside studio</button></>);

    expect(await screen.findByText(/saved letter cannot be read/i)).toBeInTheDocument();
    expect(screen.queryByText(/compliance check is clean/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /revert to revision 1/i })).toBeEnabled();
    const textarea = screen.getByRole('textbox', { name: 'Dispute letter content' });
    expect(textarea).toHaveValue('');
    fireEvent.change(textarea, { target: { value: 'Half a replacement' } });
    expect(screen.getByRole('button', { name: 'Rewrite' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Download PDF Packet' })).toBeDisabled();
    screen.getByRole('button', { name: 'Outside studio' }).focus();
    fireEvent.blur(textarea);
    await new Promise(resolve => setTimeout(resolve, 20));
    const saves = () => vi.mocked(global.fetch).mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(saves()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /save letter/i }));
    await waitFor(() => expect(saves()).toHaveLength(1));
  });

  it('says when the history a letter relies on changed, and stops the packet download', async () => {
    global.fetch = vi.fn(async () => new Response(JSON.stringify({
      content: 'Original letter', current_revision: 1, immutable_reason: null, lint: { findings: [] }, revisions: [], library: null, history_issue: 'The dispute history this letter relies on has changed.',
    }), { status: 200 })) as typeof fetch;
    render(<LetterStudio disputeId="dispute-5" initialLetter="Original letter" />);
    expect(await screen.findByText('The dispute history this letter relies on has changed.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download PDF Packet' })).toBeDisabled();
  });

  it('keeps the current letter editable and marks a damaged old revision unavailable with no revert button', async () => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/letter')) {
        return new Response(JSON.stringify({
          content: 'Current healthy letter',
          current_revision: 2,
          immutable_reason: null,
          lint: { findings: [], blocked: false },
          library: null,
          revisions: [
            { id: 'rev-2', revision: 2, source: 'manual', tone_label: null, warnings_acknowledged: false, created_by: 'admin-1', created_at: '2026-08-03T00:00:00.000Z', content: 'Current healthy letter', content_unreadable: false },
            { id: 'rev-1', revision: 1, source: 'generated', tone_label: null, warnings_acknowledged: false, created_by: 'admin-1', created_at: '2026-08-02T00:00:00.000Z', content: null, content_unreadable: true },
          ],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ findings: [] }), { status: 200 });
    }) as typeof fetch;

    render(<LetterStudio disputeId="dispute-3" initialLetter="" />);

    expect(await screen.findByDisplayValue('Current healthy letter')).toBeInTheDocument();
    expect(screen.getByText(/revision 1/i)).toBeInTheDocument();
    expect(screen.getByText(/unavailable/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /revert to revision 1/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /revert to revision 2/i })).toBeInTheDocument();
  });
});
