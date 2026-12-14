'use client';

import * as React from 'react';
import type { ClientBillingView } from '@/lib/client-billing';
import { DeletionChargesPanel } from './DeletionChargesPanel';
import { FeeTermsPanel } from './FeeTermsPanel';
import { RoundInvoicesPanel } from './RoundInvoicesPanel';
import { loadCharges, loadFeeTerms, loadRoundInvoices, type Charge, type FeeTermsDto, type RoundInvoice } from './api';

type Engagement = ClientBillingView['engagements'][number];

/**
 * Per-deletion billing panels for one engagement. Every Credit Restoration engagement is pay-per-delete
 * (ADR 0010); credit audits get fee terms only.
 */
export function EngagementBillingPanels({ clientId, engagement, reports, invoices, ledger, onChanged }: {
  clientId: string;
  engagement: Engagement;
  reports: ClientBillingView['credit_reports'];
  invoices: ClientBillingView['invoices'];
  ledger: ClientBillingView['ledger'];
  onChanged: () => void | Promise<void>;
}) {
  const isAudit = engagement.service_type === 'credit_audit';
  const isPerDeletion = engagement.service_type === 'credit_restoration';
  const [terms, setTerms] = React.useState<FeeTermsDto | null>(null);
  const [charges, setCharges] = React.useState<Charge[]>([]);
  const [roundInvoices, setRoundInvoices] = React.useState<RoundInvoice[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [ready, setReady] = React.useState(false);

  const reload = React.useCallback(async () => {
    const [termsResult, chargesResult, invoicesResult] = await Promise.all([
      loadFeeTerms(clientId, engagement.id),
      isPerDeletion ? loadCharges(clientId) : null,
      isPerDeletion ? loadRoundInvoices(clientId) : null,
    ]);
    const failed = !termsResult.ok || (chargesResult && !chargesResult.ok) || (invoicesResult && !invoicesResult.ok);
    setError(failed ? 'Could not load the deletion billing details. Reload the page to try again.' : null);
    if (termsResult.ok) setTerms(termsResult.data.terms);
    if (chargesResult?.ok) setCharges(chargesResult.data.charges);
    if (invoicesResult?.ok) setRoundInvoices(invoicesResult.data.invoices);
    setReady(true);
  }, [clientId, engagement.id, isPerDeletion]);

  React.useEffect(() => {
    if (isAudit || isPerDeletion) void reload();
  }, [isAudit, isPerDeletion, reload]);

  if (!isAudit && !isPerDeletion) return null;

  const engagementCharges = charges.filter((charge) => charge.serviceEngagementId === engagement.id);
  const changed = async () => {
    await Promise.all([reload(), onChanged()]);
  };
  const refunds = ledger
    .filter((entry) => entry.kind === 'refund')
    .map((entry) => ({ id: entry.id, invoice_id: entry.invoice_id, amount_cents: entry.amount_cents, received_at: entry.received_at }));

  return (
    <div className="space-y-6">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {ready && <FeeTermsPanel clientId={clientId} engagementId={engagement.id} terms={terms} onChanged={changed} />}
      {ready && isPerDeletion && (
        <>
          <DeletionChargesPanel
            clientId={clientId}
            engagementId={engagement.id}
            charges={engagementCharges}
            reports={reports}
            invoices={invoices.map((invoice) => ({ id: invoice.id, invoice_number: invoice.invoice_number }))}
            refunds={refunds}
            feeTermsLocked={terms?.status === 'locked'}
            onChanged={changed}
          />
          <RoundInvoicesPanel clientId={clientId} engagementId={engagement.id} charges={engagementCharges} invoices={roundInvoices} onChanged={changed} />
        </>
      )}
    </div>
  );
}
