import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PortalUploadModal from '../PortalUploadModal';
import PortalDocuments from '../PortalDocuments';
import type { Document } from '../types';

describe('PortalUploadModal', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers every portal document type, including proof of address and the Social Security card', () => {
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={() => {}} />);
    const select = screen.getByLabelText('Document type');
    const values = Array.from(select.querySelectorAll('option')).map((option) => option.getAttribute('value'));
    expect(values).toEqual(['id_document', 'proof_of_address', 'ssn_card', 'credit_report', 'dispute_letter', 'correspondence', 'other']);
  });

  it('opens the rear camera on phones for identity documents through the file input, never getUserMedia', async () => {
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={() => {}} />);
    const input = screen.getByLabelText('Choose a file or take a photo');
    expect(input).toHaveAttribute('accept', 'image/*,application/pdf');
    expect(input).toHaveAttribute('capture', 'environment');
  });

  it('shows the server refusal inline when the file type is not allowed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: 'For this document type, upload a photo (JPEG, PNG, GIF or WebP) or a PDF.' }),
    }));
    const onUploadComplete = vi.fn();
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={onUploadComplete} />);

    await userEvent.upload(screen.getByLabelText('Choose a file or take a photo'), new File(['%PDF-1.4'], 'card.pdf', { type: 'application/pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('upload a photo (JPEG, PNG, GIF or WebP) or a PDF');
    expect(onUploadComplete).not.toHaveBeenCalled();
  });

  it('refuses a file type the selected document type does not allow before uploading', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={() => {}} />);

    await userEvent.upload(
      screen.getByLabelText('Choose a file or take a photo'),
      new File(['x'], 'card.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
      { applyAccept: false },
    );

    expect(await screen.findByRole('alert')).toHaveTextContent('upload a photo');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('PortalDocuments', () => {
  const base: Document = {
    id: 'doc-1', file_name: 'card.jpg', file_type: 'ssn_card', document_type: 'ssn_card', mime_type: 'image/jpeg', file_size: 10,
    uploaded_by: 'client', review_status: 'pending_review', rejection_reason: null, created_at: '2026-12-01T00:00:00.000Z', reviewed_at: null,
  };

  it('shows the review status of every document and the reason a document was rejected', () => {
    render(<PortalDocuments onUpload={() => {}} documents={[
      base,
      { ...base, id: 'doc-2', file_name: 'id.jpg', document_type: 'government_id', review_status: 'accepted' },
      { ...base, id: 'doc-3', file_name: 'bill.pdf', document_type: 'proof_of_address', review_status: 'rejected', rejection_reason: 'The address is cut off' },
    ]} />);

    expect(screen.getByText('Waiting for review')).toBeInTheDocument();
    expect(screen.getByText('Accepted')).toBeInTheDocument();
    expect(screen.getByText('Rejected')).toBeInTheDocument();
    expect(screen.getByText(/The address is cut off/)).toBeInTheDocument();
    expect(screen.getByText(/Social Security card/)).toBeInTheDocument();
  });
});
