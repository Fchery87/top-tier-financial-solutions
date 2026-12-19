import * as React from 'react';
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

  it('offers a camera input that opens the rear camera and a separate file input without capture', () => {
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={() => {}} />);
    const photo = screen.getByLabelText('Take a photo');
    expect(photo).toHaveAttribute('accept', 'image/*');
    expect(photo).toHaveAttribute('capture', 'environment');
    const file = screen.getByLabelText('Choose a file');
    expect(file).not.toHaveAttribute('capture');
    expect(file.getAttribute('accept')).toContain('application/pdf');
    expect(file.getAttribute('accept')).toContain('image/jpeg');
  });

  it('accepts exactly the MIME set of the selected document type on the file input', async () => {
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={() => {}} />);
    const file = screen.getByLabelText('Choose a file');
    expect(file.getAttribute('accept')).not.toContain('text/plain');
    expect(file.getAttribute('accept')).not.toContain('wordprocessingml');
    await userEvent.selectOptions(screen.getByLabelText('Document type'), 'credit_report');
    expect(file.getAttribute('accept')).toContain('text/plain');
    expect(file.getAttribute('accept')).toContain('wordprocessingml');
  });

  it('lets a phone user pick a PDF through the file input and upload it', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
    vi.stubGlobal('fetch', fetchMock);
    const onUploadComplete = vi.fn();
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={onUploadComplete} />);

    await userEvent.upload(screen.getByLabelText('Choose a file'), new File(['%PDF-1.4'], 'bill.pdf', { type: 'application/pdf' }));
    expect(screen.getByText('bill.pdf')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(onUploadComplete).toHaveBeenCalled();
  });

  it('resets both file inputs after a pick so choosing the same file again fires onChange', async () => {
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={() => {}} />);
    const file = screen.getByLabelText('Choose a file') as HTMLInputElement;
    const photo = screen.getByLabelText('Take a photo') as HTMLInputElement;
    await userEvent.upload(file, new File(['%PDF-1.4'], 'bill.pdf', { type: 'application/pdf' }));
    await userEvent.upload(photo, new File(['x'], 'shot.jpg', { type: 'image/jpeg' }));
    expect(file.value).toBe('');
    expect(photo.value).toBe('');
  });

  it('moves focus into the dialog, traps Tab, closes on Escape and returns focus to the trigger', async () => {
    function Harness() {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open upload</button>
          <PortalUploadModal open={open} onClose={() => setOpen(false)} onUploadComplete={() => {}} />
        </>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open upload' });
    await userEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Upload a document' });
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab never leaves the dialog, in either direction.
    for (let i = 0; i < 12; i++) {
      await userEvent.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    for (let i = 0; i < 12; i++) {
      await userEvent.tab({ shift: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
    }

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('shows the server refusal inline when the file type is not allowed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ error: 'For this document type, upload a photo (JPEG, PNG, GIF or WebP) or a PDF.' }),
    }));
    const onUploadComplete = vi.fn();
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={onUploadComplete} />);

    await userEvent.upload(screen.getByLabelText('Choose a file'), new File(['%PDF-1.4'], 'card.pdf', { type: 'application/pdf' }));
    await userEvent.click(screen.getByRole('button', { name: 'Upload' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('upload a photo (JPEG, PNG, GIF or WebP) or a PDF');
    expect(onUploadComplete).not.toHaveBeenCalled();
  });

  it('refuses a file type the selected document type does not allow before uploading', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<PortalUploadModal open onClose={() => {}} onUploadComplete={() => {}} />);

    await userEvent.upload(
      screen.getByLabelText('Choose a file'),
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
