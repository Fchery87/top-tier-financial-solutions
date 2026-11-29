import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentsTab, type DocumentRow, type OpenRequestRow } from '@/components/workspace/client-detail/DocumentsTab';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const doc = (over: Partial<DocumentRow>): DocumentRow => ({
  id: 'd1',
  documentType: 'government_id',
  fileName: 'license.pdf',
  uploadedByKind: 'client',
  reviewStatus: 'accepted',
  rejectionReason: null,
  createdAt: '2026-11-20T10:00:00.000Z',
  ...over,
});

const documents: DocumentRow[] = [
  doc({ id: 'old', fileName: 'old.pdf', createdAt: '2026-11-01T10:00:00.000Z', uploadedByKind: 'staff' }),
  doc({ id: 'new', fileName: 'new.pdf', createdAt: '2026-11-10T10:00:00.000Z' }),
  doc({ id: 'pend-old', fileName: 'pending-old.pdf', reviewStatus: 'pending_review', createdAt: '2026-11-05T10:00:00.000Z' }),
  doc({ id: 'pend-new', fileName: 'pending-new.pdf', reviewStatus: 'pending_review', createdAt: '2026-11-15T10:00:00.000Z', documentType: 'ssn_card' }),
  doc({ id: 'rej', fileName: '<b>bad</b>.pdf', reviewStatus: 'rejected', rejectionReason: '<i>Blurry</i>', createdAt: '2026-11-03T10:00:00.000Z' }),
];

const requests: OpenRequestRow[] = [
  { id: 'r1', documentType: 'proof_of_address', requestedAt: '2026-11-18T10:00:00.000Z', remindersSent: 2 },
];

function respond(status: number, body: unknown = {}) {
  global.fetch = vi.fn(async () => new Response(JSON.stringify(body), { status })) as never;
}

describe('DocumentsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    respond(200);
  });

  it('lists documents needing review first, then the rest newest first', () => {
    render(<DocumentsTab clientId="c1" canWrite documents={documents} requests={[]} />);
    const names = screen.getAllByTestId('document-row').map((row) => within(row).getByTestId('file-name').textContent);
    expect(names).toEqual(['pending-new.pdf', 'pending-old.pdf', 'new.pdf', '<b>bad</b>.pdf', 'old.pdf']);
    expect(screen.getByRole('heading', { name: 'Needs review' })).toBeInTheDocument();
  });

  it('shows type label, uploader, date and a text status badge per row', () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[3]]} requests={[]} />);
    const row = screen.getByTestId('document-row');
    expect(within(row).getByText('Social Security card')).toBeInTheDocument();
    expect(within(row).getByText(/Client/)).toBeInTheDocument();
    expect(within(row).getByText('Needs review', { selector: 'span' })).toBeInTheDocument();
  });

  it('renders file names and rejection reasons as plain text', () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[4]]} requests={[]} />);
    expect(screen.getByText('<b>bad</b>.pdf')).toBeInTheDocument();
    expect(screen.getByText(/<i>Blurry<\/i>/)).toBeInTheDocument();
    expect(document.querySelector('b, i')).toBeNull();
  });

  it('links View and Download through the authorized download route, never a storage URL', () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[1]]} requests={[]} />);
    const link = screen.getByRole('link', { name: /View new\.pdf/ });
    expect(link).toHaveAttribute('href', '/api/workspace/clients/c1/documents/new/download');
    const download = screen.getByRole('link', { name: /Download new\.pdf/ });
    expect(download).toHaveAttribute('href', '/api/workspace/clients/c1/documents/new/download?disposition=attachment');
    for (const l of [link, download]) {
      expect(l).toHaveAttribute('target', '_blank');
      expect(l).toHaveAttribute('rel', 'noopener noreferrer');
    }
  });

  it('accepts a document and refreshes', async () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[3]]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /Accept/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/workspace/clients/c1/documents/pend-new/review',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ decision: 'accept' }) }),
    );
  });

  it('shows a visible message when the document was already reviewed', async () => {
    respond(409, { error: 'This document was just reviewed by someone else', code: 'ALREADY_REVIEWED' });
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[3]]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /Accept/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This document was just reviewed by someone else');
    expect(refresh).toHaveBeenCalled();
  });

  it('keeps Reject confirm disabled until a reason is typed, then posts it', async () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[3]]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /Reject/ }));
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Reject document' });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'Too blurry');
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/workspace/clients/c1/documents/pend-new/review',
      expect.objectContaining({ body: JSON.stringify({ decision: 'reject', reason: 'Too blurry' }) }),
    );
  });

  it('requests a document through the requests route', async () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Request a document' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.selectOptions(within(dialog).getByLabelText('Document type'), 'ssn_card');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/workspace/clients/c1/requests',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ kind: 'upload_document', documentType: 'ssn_card' }) }),
    );
  });

  it('shows a message when the document was already requested', async () => {
    respond(409, { error: 'This document has already been requested', code: 'REQUEST_EXISTS' });
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Request a document' }));
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send request' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('already been requested');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('lists open requests and cancels one', async () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={requests} />);
    expect(screen.getByText(/Proof of address/)).toBeInTheDocument();
    expect(screen.getByText(/Requested .* · 2 reminders sent/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Cancel request/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(global.fetch).toHaveBeenCalledWith('/api/workspace/clients/c1/requests/r1', expect.objectContaining({ method: 'DELETE' }));
  });

  it('uploads a file as a staff document with form data', async () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    const dialog = screen.getByRole('dialog');
    const upload = within(dialog).getByRole('button', { name: 'Upload document' });
    expect(upload).toBeDisabled();
    await userEvent.selectOptions(within(dialog).getByLabelText('Document type'), 'proof_of_address');
    await userEvent.upload(within(dialog).getByLabelText('File'), new File(['x'], 'bill.pdf', { type: 'application/pdf' }));
    await userEvent.click(upload);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('/api/workspace/clients/c1/documents');
    const body = (init as RequestInit).body as FormData;
    expect(body.get('document_type')).toBe('proof_of_address');
    expect((body.get('file') as File).name).toBe('bill.pdf');
  });

  it('rejects an oversized file before sending', async () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    const dialog = screen.getByRole('dialog');
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'big.pdf', { type: 'application/pdf' });
    await userEvent.upload(within(dialog).getByLabelText('File'), big);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/5 MB/);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('hides every write control without clients:write but keeps View', () => {
    render(<DocumentsTab clientId="c1" canWrite={false} documents={documents} requests={requests} />);
    for (const name of [/Accept/, /Reject/, /Cancel request/, 'Upload', 'Request a document']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.getAllByRole('link', { name: /View/ }).length).toBeGreaterThan(0);
  });

  it('shows an empty state', () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={[]} />);
    expect(screen.getByText(/No documents yet/)).toBeInTheDocument();
  });

  it('shows the server message for an Accept validation error without refreshing', async () => {
    respond(400, { error: 'decision must be accept or reject' });
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[3]]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /Accept/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('decision must be accept or reject');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows Reject 400 in the dialog and keeps it open', async () => {
    respond(400, { error: 'A reason is required', code: 'REASON_REQUIRED' });
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[3]]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /Reject/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'x');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject document' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('A reason is required');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows Reject 409 in the dialog and refreshes the list', async () => {
    respond(409, { error: 'This document was just reviewed by someone else', code: 'ALREADY_REVIEWED' });
    render(<DocumentsTab clientId="c1" canWrite documents={[documents[3]]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: /Reject/ }));
    const dialog = screen.getByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Reason'), 'x');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Reject document' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('reviewed by someone else');
    expect(refresh).toHaveBeenCalled();
  });

  it('shows a message and refreshes when Cancel finds the request already closed', async () => {
    respond(409, { error: 'This request is already fulfilled', code: 'REQUEST_CLOSED' });
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={requests} />);
    await userEvent.click(screen.getByRole('button', { name: /Cancel request/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already fulfilled');
    expect(refresh).toHaveBeenCalled();
  });

  it('shows an upload server error in the dialog', async () => {
    respond(400, { error: 'Invalid file type.' });
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));
    const dialog = screen.getByRole('dialog');
    await userEvent.upload(within(dialog).getByLabelText('File'), new File(['x'], 'a.pdf', { type: 'application/pdf' }));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload document' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Invalid file type.');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('resets the document type when the dialog is closed', async () => {
    render(<DocumentsTab clientId="c1" canWrite documents={[]} requests={[]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Request a document' }));
    await userEvent.selectOptions(screen.getByLabelText('Document type'), 'ssn_card');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Request a document' }));
    expect(screen.getByLabelText('Document type')).toHaveValue('government_id');
  });
});
