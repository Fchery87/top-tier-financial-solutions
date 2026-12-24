'use client';

import * as React from 'react';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { EARLIER_ITEM_RESULTS, type EarlierItemResult } from '@/lib/bureau-letter-templates';
import { isPartialWrongField, type StaffFactTarget } from './services/buildLetterGenerationPayload';
import type { StaffFactDraft } from './types/letter-generation';
import { BUREAUS, SECONDARY_BUREAUS } from './types';

const EMPTY: StaffFactDraft = { field: '', reported: '', accurate: '', frivolousReason: '' };
const WRONG_FIELD_INPUTS = [
  { key: 'field', label: 'Wrong field', hint: 'e.g. payment status' },
  { key: 'reported', label: 'Reported value', hint: undefined },
  { key: 'accurate', label: 'Accurate value', hint: undefined },
] as const;

const RESULT_LABELS: Record<EarlierItemResult, string> = {
  verified: 'Verified', updated: 'Updated', deleted: 'Deleted', frivolous: 'Called frivolous',
};
const RESULT_OPTIONS = [{ value: '', label: 'Not stated' }, ...EARLIER_ITEM_RESULTS.map(value => ({ value, label: RESULT_LABELS[value] }))];

/** The only facts staff type for a bureau letter, one group for each item at each bureau. */
export function StaffFactsFields({ targets, drafts, setDrafts, withWrongField }: {
  targets: StaffFactTarget[];
  drafts: Record<string, StaffFactDraft>;
  setDrafts: React.Dispatch<React.SetStateAction<Record<string, StaffFactDraft>>>;
  withWrongField: boolean;
}) {
  const idPrefix = React.useId();
  if (targets.length === 0) return null;
  const change = (key: string, part: Partial<StaffFactDraft>) =>
    setDrafts(current => ({ ...current, [key]: { ...EMPTY, ...current[key], ...part } }));
  const update = (key: string, part: keyof StaffFactDraft, value: string) => change(key, { [part]: value });

  return (
    <div className="space-y-3 rounded-lg border border-border p-4">
      <p className="text-sm font-medium">Facts for each item and bureau (optional)</p>
      <p className="text-xs text-muted-foreground">Each entry goes only into that bureau&apos;s letter about that item. Earlier disputes, dates and results are read from the record unless you state one here.</p>
      {targets.map((target, index) => {
        const bureau = [...BUREAUS, ...SECONDARY_BUREAUS].find(option => option.code === target.bureau)?.label ?? target.bureau;
        const draft = drafts[target.key] ?? EMPTY;
        const id = `${idPrefix}-${index}`;
        const partial = withWrongField && isPartialWrongField(draft);
        return (
          <fieldset key={target.key} className="min-w-0 space-y-2 rounded-md border border-border p-3">
            <legend className="px-1 text-sm font-medium">{target.label} at {bureau}</legend>
            {withWrongField && (
              <div className="grid gap-2 md:grid-cols-3">
                {WRONG_FIELD_INPUTS.map(input => (
                  <div key={input.key} className="space-y-1">
                    <label htmlFor={`${id}-${input.key}`} className="text-xs font-medium">{input.label}</label>
                    <Input id={`${id}-${input.key}`} placeholder={input.hint} value={draft[input.key]} aria-invalid={partial && !draft[input.key].trim()}
                      onChange={event => update(target.key, input.key, event.target.value)} />
                  </div>
                ))}
              </div>
            )}
            {partial && <p role="alert" className="text-xs text-destructive">Fill in all three, or clear them. A partly filled wrong field is not sent.</p>}
            <div className="space-y-1">
              <label htmlFor={`${id}-frivolous`} className="text-xs font-medium">Only if {bureau} called an earlier dispute of this item frivolous: the reason it gave</label>
              <Input id={`${id}-frivolous`} value={draft.frivolousReason} onChange={event => update(target.key, 'frivolousReason', event.target.value)} />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${id}-result`} className="text-xs font-medium">Only if the last dispute covered several items: what {bureau} decided about this one</label>
              <Select id={`${id}-result`} value={draft.earlierResult ?? ''} options={RESULT_OPTIONS}
                onChange={event => change(target.key, { earlierResult: event.target.value as EarlierItemResult | '' })} />
            </div>
            <label className="flex items-start gap-2 text-xs">
              <input type="checkbox" className="mt-0.5" checked={draft.differentItem ?? false}
                onChange={event => change(target.key, { differentItem: event.target.checked })} />
              I checked: an earlier dispute that may be about this item is about a different one
            </label>
          </fieldset>
        );
      })}
    </div>
  );
}
