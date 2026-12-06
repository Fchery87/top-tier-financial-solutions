'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Dialog } from '@/components/ui/Dialog';
import { negativeItemTypeEnum } from '@/db/schema';
import { formatItemType } from '@/lib/format';
import { BUREAU_COLUMNS } from './report-grid/types';
import {
  CONTROL_CLASS, DialogActions, FieldError, LABEL_CLASS, REASON_MAX_LENGTH, TEXTAREA_CLASS,
  MissingHint, parseDollars, postJson, useSubmit,
} from './item-action-shared';


interface ManualItemDialogProps {
  open: boolean;
  clientId: string;
  reportId: string;
  onClose: () => void;
}

/** Adds a negative item staff can see on the report but the parser missed. */
export function ManualItemDialog({ open, clientId, reportId, onClose }: ManualItemDialogProps) {
  const router = useRouter();
  const ids = React.useId();
  const [creditorName, setCreditorName] = React.useState('');
  const [originalCreditor, setOriginalCreditor] = React.useState('');
  const [itemType, setItemType] = React.useState('');
  const [dollars, setDollars] = React.useState('');
  const [delinquency, setDelinquency] = React.useState('');
  const [bureaus, setBureaus] = React.useState<Record<'transunion' | 'experian' | 'equifax', boolean>>({ transunion: false, experian: false, equifax: false });
  const [reason, setReason] = React.useState('');

  const amount = dollars.trim() === '' ? null : parseDollars(dollars);
  const cents = amount?.ok ? amount.cents : null;
  const amountError = amount && !amount.ok ? amount.error : null;
  const valid = creditorName.trim().length > 0 && itemType !== '' && Object.values(bureaus).some(Boolean)
    && reason.trim().length > 0 && !amountError;

  const hint = creditorName.trim().length === 0 ? 'Enter the creditor name.'
    : itemType === '' ? 'Choose an item type.'
    : !Object.values(bureaus).some(Boolean) ? 'Choose at least one bureau.'
    : amountError ? null
    : reason.trim().length === 0 ? 'Enter a reason.'
    : null;
  const hintId = `${ids}-hint`;

  const { submit, pending, error } = useSubmit(
    () => postJson(`/api/workspace/clients/${clientId}/negative-items`, {
      creditReportId: reportId,
      creditorName: creditorName.trim(),
      ...(originalCreditor.trim() ? { originalCreditor: originalCreditor.trim() } : {}),
      itemType,
      ...(cents !== null ? { amount: cents } : {}),
      ...(delinquency ? { dateOfFirstDelinquency: delinquency } : {}),
      onTransunion: bureaus.transunion,
      onExperian: bureaus.experian,
      onEquifax: bureaus.equifax,
      reason: reason.trim(),
    }),
    () => {
      router.refresh();
      onClose();
    },
  );

  const amountId = `${ids}-amount-error`;
  const serverId = `${ids}-server`;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Add missing item"
      description="Use this for a negative item you can see on the report that the parser missed."
      footer={<DialogActions label="Add item" pendingLabel="Adding…" disabled={!valid} pending={pending} describedBy={!valid && hint ? hintId : undefined} onCancel={onClose} onSubmit={submit} />}
    >
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (valid) void submit(); }}>
        <div>
          <label htmlFor={`${ids}-creditor`} className={LABEL_CLASS}>Creditor name</label>
          <input id={`${ids}-creditor`} className={CONTROL_CLASS} maxLength={120} autoComplete="off" value={creditorName} onChange={(event) => setCreditorName(event.target.value)} />
        </div>
        <div>
          <label htmlFor={`${ids}-original`} className={LABEL_CLASS}>Original creditor (optional)</label>
          <input id={`${ids}-original`} className={CONTROL_CLASS} maxLength={120} autoComplete="off" value={originalCreditor} onChange={(event) => setOriginalCreditor(event.target.value)} />
        </div>
        <div>
          <label htmlFor={`${ids}-type`} className={LABEL_CLASS}>Item type</label>
          <select id={`${ids}-type`} className={CONTROL_CLASS} value={itemType} onChange={(event) => setItemType(event.target.value)}>
            <option value="" disabled>Choose a type</option>
            {negativeItemTypeEnum.enumValues.map((type) => <option key={type} value={type}>{formatItemType(type)}</option>)}
          </select>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor={`${ids}-amount`} className={LABEL_CLASS}>Balance in dollars (optional)</label>
            <input id={`${ids}-amount`} type="number" min={0} step="0.01" inputMode="decimal" className={CONTROL_CLASS} value={dollars}
              aria-invalid={amountError ? true : undefined} aria-describedby={amountError ? amountId : undefined}
              onChange={(event) => setDollars(event.target.value)} />
            {amountError && <FieldError id={amountId}>{amountError}</FieldError>}
          </div>
          <div>
            <label htmlFor={`${ids}-dofd`} className={LABEL_CLASS}>Date of first delinquency (optional)</label>
            <input id={`${ids}-dofd`} type="date" className={CONTROL_CLASS} value={delinquency} onChange={(event) => setDelinquency(event.target.value)} />
          </div>
        </div>
        <fieldset>
          <legend className={LABEL_CLASS}>Reported by</legend>
          <div className="flex flex-wrap gap-x-4">
            {BUREAU_COLUMNS.map((bureau) => (
              <label key={bureau.id} className="flex min-h-11 items-center gap-2 text-sm">
                <input type="checkbox" className="h-5 w-5" checked={bureaus[bureau.id]}
                  onChange={(event) => setBureaus((current) => ({ ...current, [bureau.id]: event.target.checked }))} />
                {bureau.label}
              </label>
            ))}
          </div>
        </fieldset>
        <div>
          <label htmlFor={`${ids}-reason`} className={LABEL_CLASS}>Reason</label>
          <textarea id={`${ids}-reason`} className={TEXTAREA_CLASS} value={reason} maxLength={REASON_MAX_LENGTH}
            aria-describedby={error ? serverId : undefined} onChange={(event) => setReason(event.target.value)} />
        </div>
        {error && <FieldError id={serverId}>{error}</FieldError>}
        {!valid && hint && !pending && <MissingHint id={hintId}>{hint}</MissingHint>}
      </form>
    </Dialog>
  );
}
