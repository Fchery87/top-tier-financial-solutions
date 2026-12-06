'use client';

import * as React from 'react';
import { Landmark, Loader2 } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Badge } from '@/components/ui/Badge';
import { Dialog } from '@/components/ui/Dialog';
import { formatCurrency } from '@/lib/format';
import type { ClientPayments } from '@/lib/payments/payments-overview';

type Invoice = ClientPayments['invoices'][number];
type Attempt = Invoice['attempts'][number];
type Method = 'demand_draft' | 'ach';

const METHOD_LABEL: Record<Method, string> = { demand_draft: 'demand draft', ach: 'ACH' };
const TAP = 'min-h-[44px] min-w-[44px]';

type Modal =
  | { kind: 'collect'; invoice: Invoice; method: Method; amountCents: number }
  | { kind: 'revoke'; authId: string }
  | { kind: 'cancel'; attemptId: string; printFileOpened: boolean }
  | { kind: 'return'; attempt: Attempt };

const localToday = () => {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};
/** Dates arrive as ISO strings over JSON, though the shared type says Date for authorizations. */
const day = (value: string | Date | null) => (value ? new Date(value).toISOString().slice(0, 10) : 'n/a');

export function PaymentsPanel({ clientId }: { clientId: string }) {
  const base = `/api/workspace/clients/${clientId}/payments`;
  const [data, setData] = React.useState<ClientPayments | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState(false);
  const [modal, setModal] = React.useState<Modal | null>(null);
  const [reason, setReason] = React.useState('');
  const [returnCode, setReturnCode] = React.useState('');
  const [paperDestroyed, setPaperDestroyed] = React.useState(false);
  const [settleDates, setSettleDates] = React.useState<Record<string, string>>({});
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);

  const load = React.useCallback(async () => {
    try {
      const response = await fetch(`/api/workspace/clients/${clientId}/payments`);
      if (!response.ok) throw new Error('load failed');
      setData(await response.json());
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [clientId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  /** Runs one money-state request at a time; a second click while pending is ignored. */
  const run = async (work: () => Promise<Response | null>): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const response = await work();
      if (response && !response.ok) {
        const body = await response.json().catch(() => ({}));
        setError(typeof body.error === 'string' && body.error ? body.error : 'Request failed');
        return false;
      }
      setModal(null);
      setReason('');
      setReturnCode('');
      setPaperDestroyed(false);
      await load();
      return true;
    } catch {
      setError('Request failed');
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const post = (url: string, body: unknown, method = 'POST') =>
    fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const attemptAction = (attemptId: string, body: Record<string, unknown>) =>
    run(() => post(`${base}/attempts/${attemptId}`, body));

  const openPrintFile = (attemptId: string) =>
    run(async () => {
      const url = `${base}/attempts/${attemptId}/draft`;
      const response = await fetch(url, { method: 'POST' });
      if (response.ok) window.open(url, '_blank', 'noopener');
      return response;
    });

  const closeModal = () => {
    if (busyRef.current) return;
    setModal(null);
    setReason('');
    setReturnCode('');
    setPaperDestroyed(false);
    setError(null);
  };

  if (loading) {
    return (
      <div className="flex justify-center py-8">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-label="Loading payments" />
      </div>
    );
  }
  if (loadError || !data) {
    return <p role="alert" className="py-4 text-center text-sm text-muted-foreground">Could not load payments for this client.</p>;
  }
  const hasAttempts = (data.invoices ?? []).some((invoice) => (invoice.attempts ?? []).length > 0);
  // Turned off with nothing in flight: nothing to show. Turned off with attempts: keep them visible so staff can
  // record what happened at the bank, but offer no new collection.
  if (!data.enabled && !hasAttempts) {
    return (
      <Card className="bg-card border border-border">
        <CardContent className="py-6 text-center text-sm text-muted-foreground">Bank collection is turned off.</CardContent>
      </Card>
    );
  }

  const authorizations = data.authorizations ?? [];
  const invoices = data.invoices ?? [];
  const returnOptions = (attempt: Attempt) => data.returnReasons.filter((item) => item.channel === attempt.method);

  const confirmModal = () => {
    if (!modal) return;
    if (modal.kind === 'collect') {
      // The exact figure shown in the dialog; the server refuses AMOUNT_CHANGED if the balance moved since.
      void run(() => post(`${base}/collect`, { invoiceId: modal.invoice.invoiceId, method: modal.method, expectedAmountCents: modal.amountCents }));
    } else if (modal.kind === 'revoke') {
      void run(() => post(`${base}/authorizations/${modal.authId}`, { reason: reason.trim() }, 'DELETE'));
    } else if (modal.kind === 'cancel') {
      void attemptAction(modal.attemptId, modal.printFileOpened
        ? { action: 'cancel', reason: reason.trim(), paperDestroyed: true }
        : { action: 'cancel', reason: reason.trim() });
    } else {
      void attemptAction(modal.attempt.id, { action: 'mark_returned', returnCode });
    }
  };

  const confirmDisabled =
    busy ||
    (modal?.kind === 'revoke' && reason.trim().length < 3) ||
    (modal?.kind === 'cancel' && (!reason.trim() || (modal.printFileOpened && !paperDestroyed))) ||
    (modal?.kind === 'return' && !returnCode);

  const modalTitle = {
    collect: 'Confirm collection',
    revoke: 'Revoke authorization',
    cancel: 'Cancel attempt',
    return: 'Record return',
  };

  return (
    <Card className="bg-card border border-border">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm font-semibold">
          <Landmark className="h-4 w-4 text-secondary" />
          Bank payments
        </CardTitle>
        <CardDescription>Collections wait {data.holdDays} days after the notice before any debit.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {error && !modal && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!data.enabled && (
          <p className="text-sm text-muted-foreground">Bank collection is turned off. Existing attempts are shown so their outcome can be recorded.</p>
        )}

        <section aria-label="Authorizations" className="space-y-2">
          <h3 className="text-sm font-medium">Authorizations</h3>
          {authorizations.length === 0 ? (
            <p className="text-sm text-muted-foreground">No bank authorization on file.</p>
          ) : (
            <ul className="divide-y divide-border">
              {authorizations.map((auth) => (
                <li key={auth.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                  <span className="capitalize">
                    {auth.accountType} ••••{auth.last4}, {auth.status}, signed {day(auth.signedAt)}
                  </span>
                  {auth.status === 'active' && (
                    <Button type="button" variant="outline" className={TAP} onClick={() => { setError(null); setModal({ kind: 'revoke', authId: auth.id }); }}>
                      Revoke
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label="Invoices" className="space-y-4">
          <h3 className="text-sm font-medium">Invoices</h3>
          {invoices.length === 0 && <p className="text-sm text-muted-foreground">No collectable invoices.</p>}
          {invoices.map((invoice) => (
            <div key={invoice.invoiceId} className="space-y-3 rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-mono text-xs">{invoice.invoiceNumber}</span>
                <Badge variant="default" className="capitalize">{invoice.status}</Badge>
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
                <div><dt className="text-xs text-muted-foreground">Invoice amount</dt><dd>{formatCurrency(invoice.amountCents)}</dd></div>
                <div>
                  <dt className="text-xs text-muted-foreground">Collectable balance</dt>
                  <dd>{invoice.balanceCents === null ? 'n/a' : formatCurrency(invoice.balanceCents)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Hold expires</dt>
                  <dd>{invoice.collect.demand_draft.ok ? day(invoice.collect.demand_draft.holdUntil) : 'n/a'}</dd>
                </div>
              </dl>

              {data.enabled && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {(['demand_draft', 'ach'] as const).map((method) => {
                    const preview = invoice.collect[method];
                    const achOff = method === 'ach' && !data.achAvailable;
                    const refused = !preview.ok;
                    const note = achOff ? 'ACH is not available yet.' : !preview.ok ? preview.reason : null;
                    const noteId = `collect-${invoice.invoiceId}-${method}`;
                    return (
                      <div key={method} className="space-y-1">
                        <Button
                          type="button"
                          variant="outline"
                          className={`${TAP} w-full whitespace-normal`}
                          disabled={achOff || refused || busy}
                          aria-describedby={note ? noteId : undefined}
                          onClick={() => {
                            if (preview.ok) { setError(null); setModal({ kind: 'collect', invoice, method, amountCents: preview.amountCents }); }
                          }}
                        >
                          {method === 'demand_draft' ? 'Collect by demand draft' : 'Collect by ACH'}
                        </Button>
                        {note && <p id={noteId} className="text-xs text-muted-foreground">{note}</p>}
                      </div>
                    );
                  })}
                </div>
              )}

              {invoice.attempts.length > 0 && (
                <ul className="divide-y divide-border border-t border-border">
                  {invoice.attempts.map((attempt) => (
                    <li key={attempt.id} className="space-y-2 py-3 text-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="capitalize">{METHOD_LABEL[attempt.method]}</span>
                        <Badge variant="default" className="capitalize">{attempt.status}</Badge>
                        <span className="text-muted-foreground">Attempt {attempt.attemptNumber}</span>
                        <span>{formatCurrency(attempt.amountCents)}</span>
                      </div>
                      {attempt.status === 'pending' && (
                        <div className="flex flex-wrap gap-2">
                          {attempt.method === 'demand_draft' && (
                            <Button type="button" variant="outline" className={TAP} disabled={busy} onClick={() => void openPrintFile(attempt.id)}>
                              Open print file
                            </Button>
                          )}
                          <Button type="button" variant="outline" className={TAP} disabled={busy} onClick={() => void attemptAction(attempt.id, { action: 'mark_deposited' })}>
                            Mark deposited
                          </Button>
                          <Button type="button" variant="ghost" className={`${TAP} text-destructive hover:text-destructive`} disabled={busy} onClick={() => { setError(null); setPaperDestroyed(false); setModal({ kind: 'cancel', attemptId: attempt.id, printFileOpened: attempt.printFileOpened }); }}>
                            Cancel attempt
                          </Button>
                        </div>
                      )}
                      {attempt.status === 'submitted' && (
                        <div className="flex flex-wrap items-end gap-2">
                          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                            Received on
                            <input
                              type="date"
                              className="min-h-[44px] rounded-md border border-border bg-background px-2 text-sm text-foreground"
                              max={localToday()}
                              value={settleDates[attempt.id] ?? localToday()}
                              onChange={(event) => setSettleDates({ ...settleDates, [attempt.id]: event.target.value })}
                            />
                          </label>
                          <Button
                            type="button"
                            variant="outline"
                            className={TAP}
                            disabled={busy || !(settleDates[attempt.id] ?? localToday())}
                            onClick={() => void attemptAction(attempt.id, { action: 'mark_settled', receivedAt: settleDates[attempt.id] ?? localToday() })}
                          >
                            Mark settled
                          </Button>
                          <Button type="button" variant="ghost" className={`${TAP} text-destructive hover:text-destructive`} disabled={busy} onClick={() => { setError(null); setModal({ kind: 'return', attempt }); }}>
                            Record return
                          </Button>
                        </div>
                      )}
                      {attempt.returnCode && <p className="text-xs text-muted-foreground">Return code {attempt.returnCode}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </section>
      </CardContent>

      <Dialog
        open={modal !== null}
        onClose={closeModal}
        title={modal ? modalTitle[modal.kind] : ''}
        footer={
          <>
            <Button type="button" variant="outline" className={TAP} onClick={closeModal} disabled={busy}>Go back</Button>
            <Button type="button" className={TAP} onClick={confirmModal} disabled={confirmDisabled}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Confirm
            </Button>
          </>
        }
      >
        {modal?.kind === 'collect' && (
          <p className="text-sm">
            Collect {formatCurrency(modal.amountCents)} by {METHOD_LABEL[modal.method]} for invoice {modal.invoice.invoiceNumber}?
          </p>
        )}
        {(modal?.kind === 'revoke' || modal?.kind === 'cancel') && (
          <label className="flex flex-col gap-1 text-sm">
            Reason
            <textarea
              className="min-h-[88px] rounded-md border border-border bg-background p-2 text-sm"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
        )}
        {modal?.kind === 'cancel' && modal.printFileOpened && (
          <label className="mt-3 flex min-h-[44px] items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={paperDestroyed}
              onChange={(event) => setPaperDestroyed(event.target.checked)}
            />
            The printed draft was destroyed or never printed
          </label>
        )}
        {modal?.kind === 'return' && (
          <label className="flex flex-col gap-1 text-sm">
            Return reason
            <select
              className="min-h-[44px] rounded-md border border-border bg-background px-2 text-sm"
              value={returnCode}
              onChange={(event) => setReturnCode(event.target.value)}
            >
              <option value="">Choose a reason</option>
              {returnOptions(modal.attempt).map((item) => (
                <option key={item.code} value={item.code}>{item.label}</option>
              ))}
            </select>
          </label>
        )}
        {error && modal && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </Dialog>
    </Card>
  );
}
