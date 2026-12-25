'use client';

import * as React from 'react';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { EARLIER_ITEM_RESULTS, type EarlierItemResult } from '@/lib/earlier-item-results';
import { isPartialWrongField, type StaffFactTarget } from './services/buildLetterGenerationPayload';
import {
  differentItemQuestionText,
  earlierResultQuestionText,
  historyQuestionsAnnouncement,
} from './services/historyQuestions';
import type { StaffFactDraft, StaffFactQuestions } from './types/letter-generation';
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

const bureauLabelFor = (code: string) =>
  [...BUREAUS, ...SECONDARY_BUREAUS].find(option => option.code === code)?.label ?? code;

/** The only facts staff type for a bureau letter, one group for each item at each bureau. */
export function StaffFactsFields({ targets, drafts, setDrafts, withWrongField, historyQuestions = {} }: {
  targets: StaffFactTarget[];
  drafts: Record<string, StaffFactDraft>;
  setDrafts: React.Dispatch<React.SetStateAction<Record<string, StaffFactDraft>>>;
  withWrongField: boolean;
  historyQuestions?: Record<string, StaffFactQuestions>;
}) {
  const idPrefix = React.useId();
  if (targets.length === 0) return null;
  const change = (key: string, part: Partial<StaffFactDraft>) =>
    setDrafts(current => ({ ...current, [key]: { ...EMPTY, ...current[key], ...part } }));
  const update = (key: string, part: keyof StaffFactDraft, value: string) => change(key, { [part]: value });
  const announcement = historyQuestionsAnnouncement(targets, historyQuestions, bureauLabelFor);
  const hasHistoryQuestions = targets.some((target) => {
    const questions = historyQuestions[target.key];
    return Boolean(
      (questions?.earlierResult && questions.earlierResult.disputes.length > 0)
      || (questions?.differentItem && questions.differentItem.disputes.length > 0),
    );
  });

  return (
    <div className="space-y-3 rounded-lg border border-border p-4">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">{announcement}</div>
      <p className="text-sm font-medium">
        {hasHistoryQuestions
          ? 'Facts for each item and bureau — history answers required, other fields optional'
          : 'Facts for each item and bureau (optional)'}
      </p>
      <p className="text-xs text-muted-foreground">
        {hasHistoryQuestions
          ? 'Answer the required dispute history questions below before generating. The wrong-field and frivolous-notice fields remain optional.'
          : "Each entry goes only into that bureau's letter about that item. Earlier disputes, dates and results are read from the record unless you are asked about one here."}
      </p>
      {targets.map((target, index) => {
        const bureau = bureauLabelFor(target.bureau);
        const draft = drafts[target.key] ?? EMPTY;
        const questions = historyQuestions[target.key];
        const earlierQuestion = questions?.earlierResult && questions.earlierResult.disputes.length > 0
          ? questions.earlierResult
          : undefined;
        const differentQuestion = questions?.differentItem && questions.differentItem.disputes.length > 0
          ? questions.differentItem
          : undefined;
        const id = `${idPrefix}-${index}`;
        const partial = withWrongField && isPartialWrongField(draft);
        return (
          <fieldset key={target.key} className="min-w-0 space-y-2 rounded-md border border-border p-3">
            <legend className="px-1 text-sm font-medium break-words">{target.label} at {bureau}</legend>
            {hasHistoryQuestions && <p className="text-xs text-muted-foreground">Optional item details</p>}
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
            {earlierQuestion && (
              <div className={`space-y-2 rounded-md border p-3 ${earlierQuestion.historyChanged ? 'border-destructive/40 bg-destructive/5' : 'border-secondary/40 bg-secondary/10'}`}>
                {earlierQuestion.historyChanged && (
                  <p id={`${id}-result-changed`} role="alert" className="text-xs font-medium text-destructive break-words">
                    This item&apos;s dispute history changed since you answered. Check the dispute below and answer again.
                  </p>
                )}
                <div className="space-y-1">
                  <label htmlFor={`${id}-result`} className="block text-xs font-medium break-words">
                    {earlierResultQuestionText(earlierQuestion.disputes[0])}
                    <span className="ml-1 font-semibold text-destructive">(Required)</span>
                  </label>
                  <Select
                    id={`${id}-result`}
                    value={draft.earlierResult ?? ''}
                    options={RESULT_OPTIONS}
                    required
                    aria-required="true"
                    aria-describedby={earlierQuestion.historyChanged ? `${id}-result-changed` : undefined}
                    onChange={event => change(target.key, { earlierResult: event.target.value as EarlierItemResult | '' })}
                  />
                </div>
              </div>
            )}
            {differentQuestion && (
              <div className={`space-y-2 rounded-md border p-3 ${differentQuestion.historyChanged ? 'border-destructive/40 bg-destructive/5' : 'border-secondary/40 bg-secondary/10'}`}>
                {differentQuestion.historyChanged && (
                  <p id={`${id}-different-changed`} role="alert" className="text-xs font-medium text-destructive break-words">
                    This item&apos;s dispute history changed since you answered. Check the {differentQuestion.disputes.length > 1 ? 'disputes' : 'dispute'} below and answer again.
                  </p>
                )}
                <label htmlFor={`${id}-different`} className="flex min-h-[2rem] cursor-pointer items-start gap-2.5 text-xs leading-relaxed break-words">
                  <input
                    id={`${id}-different`}
                    type="checkbox"
                    className="mt-0.5 h-4 w-4 shrink-0 rounded border-input focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    checked={draft.differentItem ?? false}
                    required
                    aria-required="true"
                    aria-describedby={differentQuestion.historyChanged ? `${id}-different-changed` : undefined}
                    onChange={event => change(target.key, { differentItem: event.target.checked })}
                  />
                  <span className="min-w-0">
                    {differentItemQuestionText(differentQuestion.disputes)}
                    <span className="ml-1 font-semibold text-destructive">(Required)</span>
                  </span>
                </label>
              </div>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}
