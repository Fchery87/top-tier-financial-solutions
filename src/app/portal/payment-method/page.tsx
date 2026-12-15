'use client';

import * as React from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Loader2, Landmark } from 'lucide-react';
import PortalInvoices from '@/components/portal/PortalInvoices';

interface MaskedAuthorization {
  id: string;
  engagementId: string;
  last4: string;
  accountType: 'checking' | 'savings';
  status: 'active' | 'revoked' | 'superseded';
  signedAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
}

interface PaymentMethodData {
  enabled: boolean;
  version: string;
  text: string;
  holdDays: number;
  engagements: { id: string; serviceType: string }[];
  authorizations: MaskedAuthorization[];
  upcoming: { invoiceNumber: string; amountCents: number; earliestCollectionDate: string }[];
}

const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
const formatDate = (value: string) => new Date(value).toISOString().slice(0, 10);
const formatMoney = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const humanize = (value: string) => capitalize(value.replace(/_/g, ' '));

const fieldClass = 'min-h-[44px]';
const labelClass = 'block text-sm font-medium mb-1';

export default function PaymentMethodPage() {
  const [data, setData] = React.useState<PaymentMethodData | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [submitError, setSubmitError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [revokingId, setRevokingId] = React.useState<string | null>(null);
  const [replacing, setReplacing] = React.useState(false);

  // Sensitive values live only in component state and are cleared after every submit that reaches the server.
  const [engagementId, setEngagementId] = React.useState('');
  const [accountType, setAccountType] = React.useState<'checking' | 'savings'>('checking');
  const [routingNumber, setRoutingNumber] = React.useState('');
  const [accountNumber, setAccountNumber] = React.useState('');
  const [accountNumberConfirm, setAccountNumberConfirm] = React.useState('');
  const [signerName, setSignerName] = React.useState('');
  const [agree, setAgree] = React.useState(false);

  const load = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetch('/api/portal/bank-authorization');
      const json = await response.json().catch(() => null);
      if (!response.ok) {
        setLoadError(json?.error || 'Failed to load your payment method');
      } else {
        setData(json as PaymentMethodData);
      }
    } catch {
      setLoadError('Failed to load your payment method');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const clearSensitive = () => {
    setRoutingNumber('');
    setAccountNumber('');
    setAccountNumberConfirm('');
    setSignerName('');
    setAgree(false);
  };

  const selectedEngagement = engagementId || data?.engagements[0]?.id || '';

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!data || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const response = await fetch('/api/portal/bank-authorization', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engagementId: selectedEngagement,
          routingNumber,
          accountNumber,
          accountNumberConfirm,
          accountType,
          signerName,
          agree,
          authorizationVersion: data.version,
        }),
      });
      const json = await response.json().catch(() => null);
      clearSensitive();
      if (!response.ok) {
        setSubmitError(json?.error || 'Could not save your bank details. Try again.');
        return;
      }
      setReplacing(false);
      await load();
    } catch {
      clearSensitive();
      setSubmitError('Could not save your bank details. Try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevoke = async (authorizationId: string) => {
    setRevokingId(authorizationId);
    setSubmitError(null);
    try {
      const response = await fetch('/api/portal/bank-authorization', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ authorizationId }),
      });
      if (!response.ok) {
        const json = await response.json().catch(() => null);
        setSubmitError(json?.error || 'Could not revoke this authorization. Try again.');
        return;
      }
      await load();
    } catch {
      setSubmitError('Could not revoke this authorization. Try again.');
    } finally {
      setRevokingId(null);
    }
  };

  const active = data?.authorizations.filter((a) => a.status === 'active') ?? [];
  const history = data?.authorizations.filter((a) => a.status !== 'active') ?? [];
  const showForm = !!data && data.enabled && data.engagements.length > 0 && (active.length === 0 || replacing);
  const canSubmit = agree && signerName.trim().length >= 2 && !submitting;

  return (
    <div className="container mx-auto px-4 md:px-6 py-8 max-w-2xl space-y-6">
      <div>
        <h1 className="font-display text-2xl md:text-3xl font-light flex items-center gap-2">
          <Landmark className="w-6 h-6" aria-hidden="true" />
          Billing &amp; Payment
        </h1>
        <p className="text-sm text-muted-foreground mt-1">Your invoices, and the bank account your invoices can be paid from by ACH.</p>
      </div>

      <PortalInvoices />

      {loading && (
        <div className="flex items-center gap-2 text-muted-foreground" role="status">
          <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
          Loading...
        </div>
      )}

      {!loading && loadError && (
        <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm">
          {loadError}
        </div>
      )}

      {!loading && data && !data.enabled && (
        <p className="text-muted-foreground">Bank payments are not available yet.</p>
      )}

      {!loading && data?.enabled && (
        <>
          {active.map((authorization) => (
            <Card key={authorization.id}>
              <CardHeader>
                <CardTitle>
                  {capitalize(authorization.accountType)} ••••{authorization.last4}
                </CardTitle>
                <CardDescription>Authorized on {formatDate(authorization.signedAt)}</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col sm:flex-row gap-3">
                <Button
                  variant="outline"
                  className="min-h-[44px] w-full sm:w-auto"
                  onClick={() => setReplacing(true)}
                  disabled={replacing}
                >
                  Replace
                </Button>
                <Button
                  variant="destructive"
                  className="min-h-[44px] w-full sm:w-auto"
                  onClick={() => void handleRevoke(authorization.id)}
                  disabled={revokingId === authorization.id}
                >
                  {revokingId === authorization.id && <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />}
                  Revoke
                </Button>
              </CardContent>
            </Card>
          ))}

          {data.upcoming.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Upcoming charges</CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2 text-sm">
                  {data.upcoming.map((item) => (
                    <li key={item.invoiceNumber}>
                      Invoice {item.invoiceNumber} for {formatMoney(item.amountCents)}. Earliest collection date {item.earliestCollectionDate}.
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}

          {submitError && !showForm && (
            <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-sm">
              {submitError}
            </div>
          )}

          {showForm && (
            <Card>
              <CardHeader>
                <CardTitle>{active.length > 0 ? 'Replace bank account' : 'Add a bank account'}</CardTitle>
                <CardDescription>We only ever show the last 4 digits after you save.</CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4" autoComplete="off">
                  {data.engagements.length > 1 && (
                    <div>
                      <label htmlFor="engagement" className={labelClass}>Service</label>
                      <select
                        id="engagement"
                        value={selectedEngagement}
                        onChange={(event) => setEngagementId(event.target.value)}
                        className={`${fieldClass} w-full rounded-lg border border-input bg-card px-3 text-base`}
                      >
                        {data.engagements.map((engagement) => (
                          <option key={engagement.id} value={engagement.id}>{humanize(engagement.serviceType)}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  <fieldset>
                    <legend className={labelClass}>Account type</legend>
                    <div className="flex gap-3">
                      {(['checking', 'savings'] as const).map((type) => (
                        <label
                          key={type}
                          className="flex min-h-[44px] flex-1 items-center gap-2 rounded-lg border border-input px-3 text-sm cursor-pointer"
                        >
                          <input
                            type="radio"
                            name="accountType"
                            value={type}
                            checked={accountType === type}
                            onChange={() => setAccountType(type)}
                            className="h-5 w-5"
                          />
                          {capitalize(type)}
                        </label>
                      ))}
                    </div>
                  </fieldset>

                  <div>
                    <label htmlFor="routing" className={labelClass}>Routing number</label>
                    <Input
                      id="routing"
                      className={fieldClass}
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={9}
                      value={routingNumber}
                      onChange={(event) => setRoutingNumber(event.target.value.replace(/\D/g, ''))}
                    />
                  </div>

                  <div>
                    <label htmlFor="account" className={labelClass}>Account number</label>
                    <Input
                      id="account"
                      className={fieldClass}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={17}
                      value={accountNumber}
                      onChange={(event) => setAccountNumber(event.target.value.replace(/\D/g, ''))}
                    />
                  </div>

                  <div>
                    <label htmlFor="account-confirm" className={labelClass}>Confirm account number</label>
                    <Input
                      id="account-confirm"
                      className={fieldClass}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={17}
                      value={accountNumberConfirm}
                      onChange={(event) => setAccountNumberConfirm(event.target.value.replace(/\D/g, ''))}
                    />
                  </div>

                  <div>
                    <p className={labelClass} id="auth-text-label">Authorization</p>
                    <div
                      className="max-h-60 overflow-y-auto rounded-lg border border-border p-3 text-sm whitespace-pre-wrap"
                      role="region"
                      aria-labelledby="auth-text-label"
                      tabIndex={0}
                    >
                      {data.text}
                    </div>
                  </div>

                  <div>
                    <label htmlFor="signer" className={labelClass}>Type your full name to sign</label>
                    <Input
                      id="signer"
                      className={fieldClass}
                      autoComplete="off"
                      value={signerName}
                      onChange={(event) => setSignerName(event.target.value)}
                    />
                  </div>

                  <label className="flex min-h-[44px] items-start gap-3 text-sm cursor-pointer py-2">
                    <input
                      type="checkbox"
                      checked={agree}
                      onChange={(event) => setAgree(event.target.checked)}
                      className="mt-0.5 h-5 w-5 shrink-0"
                    />
                    I have read and agree
                  </label>

                  {submitError && (
                    <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
                      {submitError}
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row gap-3">
                    <Button type="submit" className="min-h-[44px] w-full sm:w-auto" disabled={!canSubmit}>
                      {submitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />}
                      Submit
                    </Button>
                    {replacing && (
                      <Button
                        type="button"
                        variant="ghost"
                        className="min-h-[44px] w-full sm:w-auto"
                        onClick={() => {
                          clearSensitive();
                          setSubmitError(null);
                          setReplacing(false);
                        }}
                      >
                        Cancel
                      </Button>
                    )}
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          {data.engagements.length === 0 && active.length === 0 && (
            <p className="text-muted-foreground text-sm">You need an active service before you can add a bank account.</p>
          )}

          {history.length > 0 && (
            <section className="text-muted-foreground" aria-label="History">
              <h2 className="text-sm font-medium mb-2">History</h2>
              <ul className="space-y-2 text-sm">
                {history.map((authorization) => (
                  <li key={authorization.id} className="rounded-lg border border-border/60 p-3">
                    {capitalize(authorization.accountType)} ••••{authorization.last4}, {authorization.status}
                    {authorization.revokedAt ? ` on ${formatDate(authorization.revokedAt)}` : ''}
                    {authorization.revokedReason ? `. ${authorization.revokedReason}` : ''}
                    <span className="block">Signed {formatDate(authorization.signedAt)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
