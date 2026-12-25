'use client';

import { useState } from 'react';
import { Download } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';

type Target = { disputeId: string } | { cycleId: string | null; ids: string[] };

export function PacketDownload({ target, disabled }: { target: Target; disabled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [notice, setNotice] = useState('');
  const [preview, setPreview] = useState(false);
  const round = 'ids' in target;
  async function download(draft: boolean) {
    const query = new URLSearchParams();
    if (draft) query.set('draft', 'true');
    if (round && !target.cycleId) target.ids.forEach(id => query.append('dispute_id', id));
    const path = round ? `dispute-cycles/${encodeURIComponent(target.cycleId || 'selection')}/packets` : `disputes/${encodeURIComponent(target.disputeId)}/packet`;
    setBusy(true);
    setMessage('');
    setNotice('');
    try {
      const response = await fetch(`/api/workspace/${path}?${query}`, { cache: 'no-store' });
      if (!response.ok) {
        const data = await response.json();
        setPreview(data.code === 'CANCELLATION_WINDOW_OPEN');
        const details = data.issues?.map((issue: { missing?: string; filename?: string; message?: string; code: string }) =>
          issue.filename
            ? `Unsupported file: ${issue.filename}`
            : issue.missing
              ? `Missing: ${issue.missing.replaceAll('_', ' ')}`
              : issue.message || 'Check the saved letter and mailing address.');
        const uniqueDetails = details
          ? [...new Set(details as string[])].filter(detail => detail !== data.error)
          : (data.blocking_checks ?? []);
        const text = [data.error, ...uniqueDetails].filter(Boolean).join(' ');
        setMessage(text);
        toast.error(text);
        return;
      }
      if (!response.headers.get('content-type')?.startsWith('application/pdf')) throw Error('Unexpected response');
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${draft ? 'draft-' : ''}dispute-${round ? 'round' : 'packet'}.pdf`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
      setPreview(false);
      const leftOut = Number(response.headers.get('x-company-letters-left-out') ?? 0);
      if (leftOut > 0) setNotice(leftOut === 1
        ? '1 letter to a creditor or collector is not in this PDF. Copy its text and mail it separately.'
        : `${leftOut} letters to creditors or collectors are not in this PDF. Copy the text of each and mail it separately.`);
    } catch {
      setMessage('PDF download failed. Try again.');
      toast.error('PDF download failed. Try again.');
    } finally { setBusy(false); }
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="h-auto whitespace-normal" disabled={disabled || busy} onClick={() => download(false)}>
          <Download aria-hidden="true" className="mr-2 size-4 shrink-0" />
          {busy ? 'Preparing PDF…' : round ? 'Download Round PDF Bundle' : 'Download PDF Packet'}
        </Button>
        {preview && <Button type="button" variant="outline" disabled={disabled || busy} onClick={() => download(true)}>Download watermarked draft</Button>}
      </div>
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      {message && <p role="alert" className="break-words text-sm text-destructive">{message}</p>}
    </div>
  );
}
