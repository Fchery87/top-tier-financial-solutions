'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Dialog } from '@/components/ui/Dialog';
import { DISPUTE_REASON_CODES } from '@/lib/dispute-reason-codes';
import { formatItemType } from '@/lib/format';
import { bureauName } from '@/lib/item-timeline';
import { OPEN_DISPUTE_STATUSES, ROUND_REFUSAL_MESSAGES, type NextRoundSummary, type RoundRefusal } from '@/lib/next-round';
import type { BureauGridAccount, GridNegativeItem } from '@/lib/report-view/bureau-grid-model';
import type { SpecificBureau } from '@/lib/tradeline-matching';
import { CONTROL_CLASS, LABEL_CLASS, MissingHint, TEXTAREA_CLASS } from './item-action-shared';

/** A client document as the panel needs it; only accepted ones are offered as evidence. */
export interface EvidenceDocumentOption {
  id: string;
  fileName: string;
  documentType: string | null;
  reviewStatus: string;
}

interface DisputeThisPanelProps {
  open: boolean;
  clientId: string;
  account: BureauGridAccount;
  documents: EvidenceDocumentOption[];
  /** The draft round adds from this report go into, for the kept reason of an item already in it. */
  round: NextRoundSummary | null;
  reasons?: ReadonlyArray<{ code: string; label: string; description: string }>;
  onClose: () => void;
}

const BUREAUS: readonly SpecificBureau[] = ['transunion', 'experian', 'equifax'];
const REASON_TEXT_MAX = 2000;
const isOpenStatus = (status: string) => (OPEN_DISPUTE_STATUSES as readonly string[]).includes(status);

type BureauState = { bureau: SpecificBureau; blocked: string | null };
type Outcome = { added: SpecificBureau[]; refused: RoundRefusal[]; error: string | null };

/** Each bureau reporting the item, with why it cannot be added (an open dispute or already in the round). */
function bureauStates(account: BureauGridAccount, item: GridNegativeItem, roundNumber: number | null): BureauState[] {
  const inRound = account.inNextRound.find((entry) => entry.negativeItemId === item.id)?.bureaus ?? [];
  return BUREAUS.filter((bureau) => item.bureaus.includes(bureau)).map((bureau) => {
    if (inRound.includes(bureau)) return { bureau, blocked: roundNumber ? `In round ${roundNumber}` : 'In the next round' };
    const open = account.disputes
      .filter((dispute) => dispute.negativeItemId === item.id && dispute.bureau === bureau && isOpenStatus(dispute.status))
      .sort((a, b) => b.round - a.round)[0];
    return { bureau, blocked: open ? `Open dispute (round ${open.round})` : null };
  });
}

const isBureau = (value: unknown): value is SpecificBureau => typeof value === 'string' && (BUREAUS as readonly string[]).includes(value);
const isRefusalCode = (value: unknown): value is RoundRefusal['code'] => typeof value === 'string' && value in ROUND_REFUSAL_MESSAGES;

function readRefusals(value: unknown): RoundRefusal[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const candidate = entry as { bureau?: unknown; code?: unknown } | null;
    return candidate && isBureau(candidate.bureau) && isRefusalCode(candidate.code) ? [{ bureau: candidate.bureau, code: candidate.code }] : [];
  });
}

async function send(method: 'POST' | 'DELETE', url: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => null)) as Record<string, unknown> | null };
}

/**
 * "Dispute this": adds one of the account's negative items to the client's next round, for the
 * bureaus picked here. An item already in the round keeps its reason and documents; adding more
 * bureaus only extends it. Letters are generated for the whole round from the wizard.
 */
export function DisputeThisPanel({ open, clientId, account, documents, round, reasons = DISPUTE_REASON_CODES, onClose }: DisputeThisPanelProps) {
  const router = useRouter();
  const ids = React.useId();
  const disputable = account.negativeItems.filter((item) => item.disposition === 'disputable');
  const skipped = account.negativeItems.filter((item) => item.disposition === 'not_disputing');
  const accepted = documents.filter((doc) => doc.reviewStatus === 'accepted');
  const knownReason = React.useCallback((code: string | null) => (code && reasons.some((reason) => reason.code === code) ? code : ''), [reasons]);
  const describe = React.useCallback((code: string) => reasons.find((reason) => reason.code === code)?.description ?? '', [reasons]);

  const [itemId, setItemId] = React.useState(() => disputable[0]?.id ?? '');
  const item = disputable.find((candidate) => candidate.id === itemId) ?? disputable[0];
  const states = item ? bureauStates(account, item, round?.cycleNumber ?? null) : [];
  // The grid says whether the item is in the round; the round summary holds the reason it keeps.
  const inRound = Boolean(item && account.inNextRound.some((entry) => entry.negativeItemId === item.id));
  const roundEntry = inRound ? round?.items.find((entry) => entry.negativeItemId === item?.id) ?? null : null;

  const initialFor = React.useCallback((target: GridNegativeItem | undefined) => {
    const code = knownReason(target?.suggestedReasonCode ?? null);
    return { code, text: code ? describe(code) : '' };
  }, [describe, knownReason]);
  const [picked, setPicked] = React.useState<SpecificBureau[]>(() => (item ? bureauStates(account, item, null).filter((state) => !state.blocked).map((state) => state.bureau) : []));
  const [reasonCode, setReasonCode] = React.useState(() => initialFor(item).code);
  const [reasonText, setReasonText] = React.useState(() => initialFor(item).text);
  const [textEdited, setTextEdited] = React.useState(false);
  const [evidence, setEvidence] = React.useState<string[]>([]);
  const [pending, setPending] = React.useState(false);
  const [outcome, setOutcome] = React.useState<Outcome | null>(null);
  const inFlight = React.useRef(false);

  const chooseItem = (nextId: string) => {
    const next = disputable.find((candidate) => candidate.id === nextId);
    setItemId(nextId);
    setPicked(next ? bureauStates(account, next, null).filter((state) => !state.blocked).map((state) => state.bureau) : []);
    const initial = initialFor(next);
    setReasonCode(initial.code);
    setReasonText(initial.text);
    setTextEdited(false);
    setOutcome(null);
  };
  const chooseReason = (code: string) => {
    setReasonCode(code);
    if (!textEdited) setReasonText(code ? describe(code) : '');
  };
  const toggle = <T,>(list: T[], value: T) => (list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value]);

  const addable = new Set(states.filter((state) => !state.blocked).map((state) => state.bureau));
  const bureaus = BUREAUS.filter((bureau) => picked.includes(bureau) && addable.has(bureau));
  // An item in the round keeps its stored reason; the route still needs one, so send it back unchanged.
  const keptCode = roundEntry?.reasonCode ?? (knownReason(item?.suggestedReasonCode ?? null) || reasons[0]?.code || '');
  const keptText = roundEntry?.reasonText ?? describe(keptCode);
  const missing = !item
    ? null
    : bureaus.length === 0
      ? 'Tick a bureau to enable Add to round.'
      : !inRound && !reasonCode
        ? 'Choose a reason to enable Add to round.'
        : !inRound && !reasonText.trim()
          ? 'Say why this item is being disputed to enable Add to round.'
          : null;

  const run = async (action: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setOutcome(null);
    try {
      await action();
    } catch {
      setOutcome({ added: [], refused: [], error: 'Could not reach the server. Try again.' });
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };

  const add = () => run(async () => {
    if (!item || missing) return;
    const result = await send('POST', `/api/workspace/clients/${clientId}/next-round`, {
      negative_item_id: item.id,
      bureaus,
      reason_code: inRound ? keptCode : reasonCode,
      reason_text: inRound ? keptText : reasonText.trim(),
      evidence_document_ids: inRound ? [] : evidence,
    });
    const refused = readRefusals(result.body?.refused);
    if (result.status === 201) {
      router.refresh();
      if (refused.length === 0) onClose();
      else setOutcome({ added: (result.body?.added as unknown[] | undefined)?.filter(isBureau) ?? [], refused, error: null });
      return;
    }
    const error = typeof result.body?.error === 'string' && result.body.error ? result.body.error : 'Could not add to the round. Try again.';
    setOutcome({ added: [], refused, error: refused.length > 0 ? null : error });
  });

  const remove = () => run(async () => {
    if (!item) return;
    const result = await send('DELETE', `/api/workspace/clients/${clientId}/next-round`, { negative_item_id: item.id });
    if (result.status >= 200 && result.status < 300) {
      router.refresh();
      onClose();
      return;
    }
    const error = typeof result.body?.error === 'string' && result.body.error ? result.body.error : 'Could not remove from the round. Try again.';
    setOutcome({ added: [], refused: [], error });
  });

  const outcomeId = `${ids}-outcome`;
  const hintId = `${ids}-hint`;
  const itemLabel = (candidate: GridNegativeItem) =>
    `${formatItemType(candidate.itemType)}${candidate.bureaus.length > 0 ? ` on ${candidate.bureaus.map(bureauName).join(', ')}` : ''}`;
  const reasonLabel = (code: string) => reasons.find((reason) => reason.code === code)?.label ?? code;
  const describedBy = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ') || undefined;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      title={`Dispute ${account.creditorName || 'item'}`}
      description="Adds the item to the client's next dispute round. Letters for the whole round are generated from the wizard."
      footer={(
        <>
          <Button variant="outline" className="min-h-11" onClick={onClose} disabled={pending}>Cancel</Button>
          {inRound && (
            <Button variant="outline" className="min-h-11" onClick={() => void remove()} disabled={pending}>Remove from round</Button>
          )}
          {item && (
            <Button className="min-h-11" onClick={() => void add()} disabled={pending || Boolean(missing)} aria-busy={pending || undefined} aria-describedby={missing ? hintId : undefined}>
              {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              Add to round
            </Button>
          )}
        </>
      )}
    >
      <form className="min-w-0 space-y-4" onSubmit={(event) => { event.preventDefault(); void add(); }}>
        {skipped.length > 0 && (
          <p className="text-sm text-muted-foreground">
            {skipped.map(itemLabel).join('; ')}: marked not disputing, so {skipped.length === 1 ? 'it cannot' : 'they cannot'} be added.
          </p>
        )}
        {!item ? (
          <p className="text-sm">This account has no item that can be disputed.</p>
        ) : (
          <>
            {disputable.length > 1 && (
              <div>
                <label htmlFor={`${ids}-item`} className={LABEL_CLASS}>Item</label>
                <select id={`${ids}-item`} className={CONTROL_CLASS} value={item.id} disabled={pending} onChange={(event) => chooseItem(event.target.value)}>
                  {disputable.map((candidate) => <option key={candidate.id} value={candidate.id}>{itemLabel(candidate)}</option>)}
                </select>
              </div>
            )}

            <fieldset className="min-w-0">
              <legend className={LABEL_CLASS}>Bureaus</legend>
              {states.length === 0 ? (
                <p className="text-sm text-muted-foreground">No bureau reports this item. Correct its bureaus first.</p>
              ) : (
                <ul className="space-y-1">
                  {states.map(({ bureau, blocked }) => {
                    const statusId = `${ids}-${bureau}-status`;
                    return (
                      <li key={bureau}>
                        <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm has-[:disabled]:cursor-not-allowed">
                          <input
                            type="checkbox"
                            className="h-5 w-5 shrink-0"
                            checked={!blocked && picked.includes(bureau)}
                            disabled={Boolean(blocked) || pending}
                            aria-describedby={blocked ? statusId : undefined}
                            onChange={() => setPicked((current) => toggle(current, bureau))}
                          />
                          <span className="font-medium">{bureauName(bureau)}</span>
                          {blocked && <span id={statusId} className="text-muted-foreground">{blocked}</span>}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </fieldset>

            {inRound ? (
              <p className="rounded-lg border border-border bg-muted/40 p-3 text-sm">
                This item is already in the round. Adding another bureau keeps the reason and supporting documents already chosen for it
                {roundEntry ? ` (${reasonLabel(roundEntry.reasonCode)}${roundEntry.evidenceDocumentIds.length > 0 ? `, ${roundEntry.evidenceDocumentIds.length} document${roundEntry.evidenceDocumentIds.length === 1 ? '' : 's'}` : ''})` : ''}.
                To change them, remove the item and add it again.
              </p>
            ) : (
              <>
                <div>
                  <label htmlFor={`${ids}-reason`} className={LABEL_CLASS}>Reason</label>
                  <select
                    id={`${ids}-reason`}
                    className={CONTROL_CLASS}
                    value={reasonCode}
                    disabled={pending}
                    aria-describedby={describedBy(item.suggestedReasonCode && `${ids}-suggested`, outcome?.error && outcomeId)}
                    onChange={(event) => chooseReason(event.target.value)}
                  >
                    <option value="">Choose a reason</option>
                    {reasons.map((reason) => <option key={reason.code} value={reason.code}>{reason.label}</option>)}
                  </select>
                  {item.suggestedReasonCode && knownReason(item.suggestedReasonCode) && (
                    <p id={`${ids}-suggested`} className="mt-1 text-xs text-muted-foreground">
                      Suggested from the report: {reasonLabel(item.suggestedReasonCode)}
                    </p>
                  )}
                </div>
                <div>
                  <label htmlFor={`${ids}-text`} className={LABEL_CLASS}>Details for the letter</label>
                  <textarea
                    id={`${ids}-text`}
                    className={TEXTAREA_CLASS}
                    value={reasonText}
                    maxLength={REASON_TEXT_MAX}
                    disabled={pending}
                    onChange={(event) => { setReasonText(event.target.value); setTextEdited(true); }}
                  />
                </div>
                <fieldset className="min-w-0">
                  <legend className={LABEL_CLASS}>Supporting documents</legend>
                  {accepted.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No accepted documents yet. Documents can be reviewed on the Documents tab.</p>
                  ) : (
                    <ul className="space-y-1">
                      {accepted.map((doc) => (
                        <li key={doc.id}>
                          <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 text-sm">
                            <input
                              type="checkbox"
                              className="h-5 w-5 shrink-0"
                              checked={evidence.includes(doc.id)}
                              disabled={pending}
                              onChange={() => setEvidence((current) => toggle(current, doc.id))}
                            />
                            <span className="min-w-0 break-words">{doc.fileName}</span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </fieldset>
              </>
            )}
          </>
        )}

        {outcome && (outcome.error || outcome.refused.length > 0) && (
          <div id={outcomeId} role="alert" className="space-y-1 text-sm text-destructive">
            {outcome.added.length > 0 && <p className="text-foreground">Added for {outcome.added.map(bureauName).join(', ')}.</p>}
            {outcome.error && <p>{outcome.error}</p>}
            {outcome.refused.length > 0 && (
              <>
                <p>{outcome.added.length > 0 ? 'Not added:' : 'Nothing was added:'}</p>
                <ul className="list-disc pl-5">
                  {outcome.refused.map((refusal) => (
                    <li key={refusal.bureau}>{bureauName(refusal.bureau)}: {ROUND_REFUSAL_MESSAGES[refusal.code]}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
        {missing && !pending && <MissingHint id={hintId}>{missing}</MissingHint>}
      </form>
    </Dialog>
  );
}
