'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Dialog } from '@/components/ui/Dialog';
import { negativeItemTypeEnum, type CorrectionField } from '@/db/schema';
import { fieldsFor, validateCorrectionValue } from '@/lib/report-view/correction-fields';
import type { BureauGridAccount, FieldValues } from '@/lib/report-view/bureau-grid-model';
import { formatItemType } from '@/lib/format';
import { bureauName } from '@/lib/item-timeline';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import { BUREAU_COLUMNS } from './report-grid/types';
import {
  CONTROL_CLASS, DialogActions, FieldError, LABEL_CLASS, REASON_MAX_LENGTH, TEXTAREA_CLASS,
  MissingHint, centsToDollars, parseDollars, postJson, useSubmit,
} from './item-action-shared';

type Kind = 'credit_account' | 'negative_item';

const FIELD_LABELS: Record<CorrectionField, string> = {
  creditor_name: 'Creditor name',
  original_creditor: 'Original creditor',
  account_number: 'Account number',
  item_type: 'Item type',
  balance: 'Balance',
  date_opened: 'Date opened',
  date_of_first_delinquency: 'Date of first delinquency',
  on_transunion: 'Reported by TransUnion',
  on_experian: 'Reported by Experian',
  on_equifax: 'Reported by Equifax',
};

const DATE_FIELDS: readonly CorrectionField[] = ['date_opened', 'date_of_first_delinquency'];
const BOOLEAN_FIELDS: readonly CorrectionField[] = ['on_transunion', 'on_experian', 'on_equifax'];

interface Target {
  /** `${kind}:${id}`, the option value. */
  key: string;
  kind: Kind;
  id: string;
  label: string;
  values: FieldValues;
  accountNumberMasked: string | null;
}

function targetsFor(account: BureauGridAccount): Target[] {
  const rows: Target[] = BUREAU_COLUMNS.flatMap((column) => {
    const cell = account.bureaus[column.id];
    return cell ? [{ key: `credit_account:${cell.rowId}`, kind: 'credit_account' as const, id: cell.rowId, label: `${column.label} account`, values: cell.values, accountNumberMasked: cell.accountNumberMasked }] : [];
  });
  if (account.unknownBureau) {
    const cell = account.unknownBureau;
    rows.push({ key: `credit_account:${cell.rowId}`, kind: 'credit_account', id: cell.rowId, label: 'Account row with no bureau', values: cell.values, accountNumberMasked: cell.accountNumberMasked });
  }
  for (const item of account.negativeItems) {
    const where = item.bureaus.length > 0 ? ` on ${item.bureaus.map((bureau: SpecificBureau) => bureauName(bureau)).join(', ')}` : '';
    rows.push({ key: `negative_item:${item.id}`, kind: 'negative_item', id: item.id, label: `${formatItemType(item.itemType)}${where} (negative item)`, values: item.values, accountNumberMasked: null });
  }
  return rows;
}

const mask = (value: string | null) => (value ? `****${value.slice(-4)}` : null);

function display(field: CorrectionField, value: string | null | undefined, target: Target): string {
  if (field === 'account_number') return target.accountNumberMasked ?? mask(value ?? null) ?? 'Not reported';
  if (value === null || value === undefined || value === '') return BOOLEAN_FIELDS.includes(field) ? 'No' : 'Not reported';
  if (field === 'balance') return /^-?\d+$/.test(value) ? `$${(Number(value) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : value;
  if (BOOLEAN_FIELDS.includes(field)) return value === 'true' ? 'Yes' : 'No';
  if (field === 'item_type') return formatItemType(value);
  return value;
}

/** What the input starts with: the current value in the unit staff type (dollars for balance). Account numbers start empty. */
function initialDraft(field: CorrectionField, current: string | null | undefined): string {
  if (field === 'account_number') return '';
  if (field === 'balance') return centsToDollars(current);
  if (BOOLEAN_FIELDS.includes(field)) return current === 'true' ? 'true' : 'false';
  return current ?? '';
}

/** The string the route stores: cents for balance, 'true'/'false' for flags, null for an empty box. */
function toWire(field: CorrectionField, draft: string): string | null {
  if (field === 'balance') {
    const parsed = parseDollars(draft);
    return parsed.ok ? String(parsed.cents) : null;
  }
  const trimmed = draft.trim();
  return trimmed === '' ? null : trimmed;
}

interface CorrectionDialogProps {
  open: boolean;
  clientId: string;
  reportId: string;
  account: BureauGridAccount;
  onClose: () => void;
}

export function CorrectionDialog({ open, clientId, reportId, account, onClose }: CorrectionDialogProps) {
  const router = useRouter();
  const ids = React.useId();
  const targets = React.useMemo(() => targetsFor(account), [account]);
  const [targetKey, setTargetKey] = React.useState(targets[0]?.key ?? '');
  const target = targets.find((candidate) => candidate.key === targetKey) ?? targets[0];
  const fields = target ? fieldsFor(target.kind) : [];
  const [field, setField] = React.useState<CorrectionField>(fields[0] ?? 'creditor_name');
  const [draft, setDraft] = React.useState(() => initialDraft(field, target?.values[field]));
  const [reason, setReason] = React.useState('');
  const [touched, setTouched] = React.useState(false);

  const reset = (nextField: CorrectionField, nextTarget: Target | undefined) => {
    setField(nextField);
    setDraft(initialDraft(nextField, nextTarget?.values[nextField]));
    setTouched(false);
  };
  const chooseTarget = (key: string) => {
    const next = targets.find((candidate) => candidate.key === key);
    setTargetKey(key);
    reset(next ? (fieldsFor(next.kind)[0] ?? field) : field, next);
  };

  const current = target?.values[field] ?? null;
  const original = target
    ? account.corrections.find((entry) => entry.targetKind === target.kind && entry.targetId === target.id && entry.field === field)
    : undefined;
  const wire = toWire(field, draft);
  const normalize = (value: string | null) => (value === '' ? null : value);
  const changed = field === 'account_number' ? wire !== null : normalize(wire) !== normalize(current);
  const validation = validateCorrectionValue(field, wire);
  const amountProblem = field === 'balance' && draft.trim() !== '' ? parseDollars(draft) : null;
  const valueError = touched && changed && !validation.ok
    ? (amountProblem && !amountProblem.ok ? amountProblem.error : validation.error)
    : null;
  const reasonText = reason.trim();
  const valid = changed && validation.ok && reason.trim().length > 0 && reason.trim().length <= REASON_MAX_LENGTH;

  const { submit, pending, error } = useSubmit(
    () => postJson(`/api/workspace/clients/${clientId}/corrections`, {
      creditReportId: reportId, targetKind: target?.kind, targetId: target?.id, field, value: wire, reason: reason.trim(),
    }),
    () => {
      router.refresh();
      onClose();
    },
  );

  const valueId = `${ids}-value`;
  const errorId = `${ids}-error`;
  const serverErrorId = `${ids}-server`;
  const hintId = `${ids}-hint`;
  const hint = !changed ? 'Change the value to enable Save.' : !validation.ok ? null : reasonText.length === 0 ? 'Enter a reason to enable Save.' : null;
  const describedBy = [valueError ? errorId : null, error ? serverErrorId : null].filter(Boolean).join(' ') || undefined;
  const fieldLabel = FIELD_LABELS[field];

  let control: React.ReactNode;
  if (BOOLEAN_FIELDS.includes(field)) {
    control = (
      <label htmlFor={valueId} className="flex min-h-11 items-center gap-2 text-sm font-medium">
        <input id={valueId} type="checkbox" className="h-5 w-5" checked={draft === 'true'} aria-describedby={describedBy}
          onChange={(event) => { setDraft(event.target.checked ? 'true' : 'false'); setTouched(true); }} />
        New value: {fieldLabel}
      </label>
    );
  } else if (field === 'item_type') {
    control = (
      <select id={valueId} className={CONTROL_CLASS} value={draft} aria-describedby={describedBy} aria-invalid={valueError ? true : undefined}
        onChange={(event) => { setDraft(event.target.value); setTouched(true); }}>
        {negativeItemTypeEnum.enumValues.map((type) => <option key={type} value={type}>{formatItemType(type)}</option>)}
      </select>
    );
  } else {
    const type = DATE_FIELDS.includes(field) ? 'date' : field === 'balance' ? 'number' : 'text';
    control = (
      <input id={valueId} type={type} className={CONTROL_CLASS} value={draft} aria-describedby={describedBy} aria-invalid={valueError ? true : undefined}
        {...(type === 'number' ? { min: 0, step: '0.01', inputMode: 'decimal' as const } : {})}
        {...(type === 'text' ? { maxLength: 120, autoComplete: 'off' } : {})}
        onChange={(event) => { setDraft(event.target.value); setTouched(true); }} />
    );
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Correct ${account.creditorName || 'account'}`}
      description="Your correction is layered over the parsed value. The parsed value is kept."
      footer={<DialogActions label="Save correction" pendingLabel="Saving…" disabled={!valid} pending={pending} describedBy={!valid && hint ? hintId : undefined} onCancel={onClose} onSubmit={submit} />}
    >
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (valid) void submit(); }}>
        <div>
          <label htmlFor={`${ids}-record`} className={LABEL_CLASS}>Record</label>
          <select id={`${ids}-record`} className={CONTROL_CLASS} value={target?.key ?? ''} onChange={(event) => chooseTarget(event.target.value)}>
            {targets.map((candidate) => <option key={candidate.key} value={candidate.key}>{candidate.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor={`${ids}-field`} className={LABEL_CLASS}>Field</label>
          <select id={`${ids}-field`} className={CONTROL_CLASS} value={field}
            onChange={(event) => reset(event.target.value as CorrectionField, target)}>
            {fields.map((option) => <option key={option} value={option}>{FIELD_LABELS[option]}</option>)}
          </select>
        </div>
        {target && (
          <div className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm">
            <p className="break-words text-muted-foreground">Current value: <span className="font-medium text-foreground">{display(field, current, target)}</span></p>
            {original && (
              <p className="break-words text-muted-foreground">Parsed value: <span className="text-foreground">{display(field, original.original, target)}</span></p>
            )}
          </div>
        )}
        <div>
          {!BOOLEAN_FIELDS.includes(field) && (
            <label htmlFor={valueId} className={LABEL_CLASS}>
              New value{field === 'balance' ? ' (dollars)' : ''}
            </label>
          )}
          {control}
          {valueError && <FieldError id={errorId}>{valueError}</FieldError>}
        </div>
        <div>
          <label htmlFor={`${ids}-reason`} className={LABEL_CLASS}>Reason</label>
          <textarea id={`${ids}-reason`} className={TEXTAREA_CLASS} value={reason} maxLength={REASON_MAX_LENGTH}
            aria-describedby={error ? serverErrorId : undefined} onChange={(event) => setReason(event.target.value)} />
        </div>
        {error && <FieldError id={serverErrorId}>{error}</FieldError>}
        {!valid && hint && !pending && <MissingHint id={hintId}>{hint}</MissingHint>}
      </form>
    </Dialog>
  );
}
