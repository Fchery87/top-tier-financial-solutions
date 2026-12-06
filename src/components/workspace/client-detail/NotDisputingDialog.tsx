'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Dialog } from '@/components/ui/Dialog';
import type { BureauGridAccount } from '@/lib/report-view/bureau-grid-model';
import { formatItemType } from '@/lib/format';
import { bureauName } from '@/lib/item-timeline';
import {
  CONTROL_CLASS, DialogActions, FieldError, LABEL_CLASS, REASON_MAX_LENGTH, TEXTAREA_CLASS,
  MissingHint, postJson, useSubmit,
} from './item-action-shared';

interface NotDisputingDialogProps {
  open: boolean;
  clientId: string;
  account: BureauGridAccount;
  onClose: () => void;
}

/** Marks a negative item as not being disputed (with a reason), or puts it back as disputable. */
export function NotDisputingDialog({ open, clientId, account, onClose }: NotDisputingDialogProps) {
  const router = useRouter();
  const ids = React.useId();
  const items = account.negativeItems;
  const [itemId, setItemId] = React.useState(() => (items.find((item) => item.disposition === 'disputable') ?? items[0])?.id ?? '');
  const [reason, setReason] = React.useState('');
  const item = items.find((candidate) => candidate.id === itemId) ?? items[0];
  const again = item?.disposition === 'not_disputing';
  const valid = Boolean(item) && (again || reason.trim().length > 0);

  const { submit, pending, error } = useSubmit(
    () => postJson(
      `/api/workspace/clients/${clientId}/negative-items/${item?.id}/disposition`,
      again ? { disposition: 'disputable' } : { disposition: 'not_disputing', reason: reason.trim() },
    ),
    () => {
      router.refresh();
      onClose();
    },
  );

  const serverId = `${ids}-server`;
  const hintId = `${ids}-hint`;
  const label = (candidate: (typeof items)[number]) =>
    `${formatItemType(candidate.itemType)}${candidate.bureaus.length > 0 ? ` on ${candidate.bureaus.map(bureauName).join(', ')}` : ''}${candidate.disposition === 'not_disputing' ? ' (not disputing)' : ''}`;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={again ? `Dispute ${account.creditorName || 'item'} again` : `Not disputing ${account.creditorName || 'item'}`}
      description={again
        ? 'This puts the item back in the disputable list.'
        : 'The item stays on the report but is left out of disputes and the next round.'}
      footer={<DialogActions label={again ? 'Dispute again' : 'Mark not disputing'} pendingLabel="Saving…" disabled={!valid} pending={pending} describedBy={!valid && item ? hintId : undefined} onCancel={onClose} onSubmit={submit} />}
    >
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (valid) void submit(); }}>
        {items.length > 1 && (
          <div>
            <label htmlFor={`${ids}-item`} className={LABEL_CLASS}>Item</label>
            <select id={`${ids}-item`} className={CONTROL_CLASS} value={item?.id ?? ''} onChange={(event) => { setItemId(event.target.value); setReason(''); }}>
              {items.map((candidate) => <option key={candidate.id} value={candidate.id}>{label(candidate)}</option>)}
            </select>
          </div>
        )}
        {!again && (
          <div>
            <label htmlFor={`${ids}-reason`} className={LABEL_CLASS}>Reason</label>
            <textarea id={`${ids}-reason`} className={TEXTAREA_CLASS} value={reason} maxLength={REASON_MAX_LENGTH}
              aria-describedby={error ? serverId : undefined} onChange={(event) => setReason(event.target.value)} />
          </div>
        )}
        {error && <FieldError id={serverId}>{error}</FieldError>}
        {!valid && item && !pending && <MissingHint id={hintId}>Enter a reason to enable Mark not disputing.</MissingHint>}
      </form>
    </Dialog>
  );
}
