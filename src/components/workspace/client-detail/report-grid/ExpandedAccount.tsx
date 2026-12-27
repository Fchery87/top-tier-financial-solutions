import * as React from 'react';
import { Button } from '@/components/ui/Button';
import type { BureauGridAccount } from '@/lib/report-view/bureau-grid-model';
import { formatCurrency, formatDate, formatDateTime, formatItemType } from '@/lib/format';
import { BUREAU_COLUMNS, type GridActionKind } from './types';
import { NOT_REPORTED, TextBadge, fieldLabel } from './BureauCellView';

const bureauName = (bureau: string) => BUREAU_COLUMNS.find((column) => column.id === bureau)?.label ?? (bureau ? bureau.charAt(0).toUpperCase() + bureau.slice(1) : 'Unknown bureau');
const words = (value: string) => value.replace(/_/g, ' ');

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="min-w-0 space-y-2">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h4>
      {children}
    </section>
  );
}

function PaymentHistory({ account }: { account: BureauGridAccount }) {
  const histories = BUREAU_COLUMNS.map((column) => account.bureaus[column.id]?.paymentHistory ?? null);
  const periods = [...new Set(histories.flatMap((history) => (history ? Object.keys(history) : [])))];
  if (periods.length === 0) return <p className="text-sm text-muted-foreground">No payment history reported.</p>;
  return (
    <div className="max-w-full overflow-x-auto">
      <table aria-label="Payment history by bureau" className="w-full min-w-[16rem] text-xs">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="p-1 text-left font-medium"><span className="sr-only">Period</span></th>
            {BUREAU_COLUMNS.map((column) => <th key={column.id} scope="col" className="p-1 text-left font-medium">{column.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {periods.map((period) => (
            <tr key={period} className="border-b border-border/50">
              <th scope="row" className="p-1 text-left font-medium">{period}</th>
              {histories.map((history, index) => (
                <td key={BUREAU_COLUMNS[index].id} className="p-1">
                  {history?.[period] ?? <span className="text-muted-foreground">{NOT_REPORTED}</span>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Findings({ account }: { account: BureauGridAccount }) {
  if (account.findings.length === 0) return <p className="text-sm text-muted-foreground">No findings on this account.</p>;
  // The model sorts Objective first; sort again so the order holds whatever the input.
  const ordered = [...account.findings].sort((a, b) => (a.tier === b.tier ? 0 : a.tier === 'objective' ? -1 : 1));
  return (
    <ul className="space-y-2">
      {ordered.map((finding, index) => (
        <li key={`${finding.kind}-${index}`} data-testid="finding" className="text-sm">
          <span className="font-medium">{finding.tier === 'objective' ? 'Objective' : 'Interpretive'}</span>
          {finding.bureau && <span className="text-muted-foreground"> · {bureauName(finding.bureau)}</span>}
          <span>: {finding.text}</span>
          {finding.tier === 'interpretive' && (
            <span className="block text-xs text-muted-foreground">Interpretive: needs approval in Held Findings before it can go in a letter.</span>
          )}
        </li>
      ))}
    </ul>
  );
}

function DisputesByRound({ account }: { account: BureauGridAccount }) {
  if (account.disputes.length === 0) return <p className="text-sm text-muted-foreground">Not disputed yet.</p>;
  const rounds = [...new Set(account.disputes.map((dispute) => dispute.round))].sort((a, b) => a - b);
  return (
    <div className="space-y-2">
      {rounds.map((round) => (
        <div key={round}>
          <p className="text-sm font-medium">Round {round}</p>
          <ul className="space-y-0.5 text-sm">
            {account.disputes.filter((dispute) => dispute.round === round).map((dispute) => (
              <li key={dispute.id}>
                {bureauName(dispute.bureau)}: {words(dispute.status)}
                {dispute.outcome ? `, outcome ${words(dispute.outcome)}` : ', no outcome yet'}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function Corrections({ account }: { account: BureauGridAccount }) {
  if (account.corrections.length === 0) return <p className="text-sm text-muted-foreground">No corrections.</p>;
  return (
    <ul className="space-y-2 text-sm">
      {account.corrections.map((correction) => (
        <li key={`${correction.targetKind}:${correction.targetId}:${correction.field}`}>
          <span className="font-medium capitalize">{fieldLabel(correction.field)}</span>: {correction.corrected ?? 'cleared'}
          <span className="block text-xs text-muted-foreground">
            Was: {correction.original ?? NOT_REPORTED} · {correction.by}, {formatDateTime(correction.at)} · {correction.reason}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Items({ account }: { account: BureauGridAccount }) {
  if (account.negativeItems.length === 0 && account.deletionCharges.length === 0) return null;
  return (
    <Section title="Negative items">
      <ul className="space-y-1 text-sm">
        {account.negativeItems.map((item) => (
          <li key={item.id} className="flex flex-wrap items-center gap-1">
            <span className="font-medium">{formatItemType(item.itemType)}</span>
            <span className="text-muted-foreground">on {item.bureaus.length > 0 ? item.bureaus.map(bureauName).join(', ') : 'no bureau recorded'}</span>
            {item.source === 'manual' && <TextBadge tone="neutral">Manual item</TextBadge>}
            {item.disposition === 'not_disputing' && <TextBadge tone="neutral">Not disputing</TextBadge>}
            {item.corrected.length > 0 && <TextBadge tone="corrected" title={`Corrected: ${item.corrected.map(fieldLabel).join(', ')}`}>corrected</TextBadge>}
          </li>
        ))}
        {account.deletionCharges.map((charge) => (
          <li key={charge.id} className="text-muted-foreground">
            Deletion charge, {bureauName(charge.bureau)}: {charge.amountCents === null ? 'price to be chosen' : formatCurrency(charge.amountCents)}, {words(charge.status)}
          </li>
        ))}
      </ul>
    </Section>
  );
}

interface ExpandedAccountProps {
  account: BureauGridAccount;
  onAction?: (kind: GridActionKind, account: BureauGridAccount) => void;
  actions?: readonly GridActionKind[];
}

export function ExpandedAccount({ account, onAction, actions }: ExpandedAccountProps) {
  const offers = (kind: GridActionKind) => !actions || actions.includes(kind);
  const hasItems = account.negativeItems.length > 0;
  const allNotDisputing = hasItems && account.negativeItems.every((item) => item.disposition === 'not_disputing');
  return (
    <div role="region" aria-label={`${account.creditorName} details`} className="space-y-4 border-t border-border bg-muted/30 p-3 md:p-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Section title="Payment history"><PaymentHistory account={account} /></Section>
        <Section title="Findings"><Findings account={account} /></Section>
        <Section title="Disputes by round"><DisputesByRound account={account} /></Section>
        <Section title="Corrections"><Corrections account={account} /></Section>
        <Items account={account} />
        {account.inNextRound.length > 0 && (
          <Section title="Next round">
            <ul className="text-sm">
              {account.inNextRound.map((entry) => <li key={entry.negativeItemId}>In the next round for {entry.bureaus.map(bureauName).join(', ')}</li>)}
            </ul>
          </Section>
        )}
      </div>
      {account.unknownBureau && (
        <p className="text-xs text-muted-foreground">
          One row on this account has no bureau recorded (opened {account.unknownBureau.dateOpened ? formatDate(`${account.unknownBureau.dateOpened}T00:00:00`) : NOT_REPORTED.toLowerCase()}).
        </p>
      )}
      {onAction && (
        <div className="flex flex-wrap gap-2">
          {offers('dispute') && hasItems && !allNotDisputing && (
            <Button size="sm" className="min-h-11" onClick={() => onAction('dispute', account)}>Dispute this</Button>
          )}
          {offers('correct') && <Button size="sm" variant="outline" className="min-h-11" onClick={() => onAction('correct', account)}>Correct</Button>}
          {offers('not_disputing') && hasItems && (
            <Button size="sm" variant="outline" className="min-h-11" onClick={() => onAction('not_disputing', account)}>{allNotDisputing ? 'Dispute again' : 'Not disputing'}</Button>
          )}
        </div>
      )}
    </div>
  );
}
