'use client';

import * as React from 'react';
import Link from 'next/link';
import { Copy, FileSignature, KeyRound, Loader2, Send } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Badge, type BadgeVariant } from '@/components/ui/Badge';
import { formatDate } from './types';

interface AgreementRow {
  id: string;
  status: string;
  template_name: string | null;
  template_version: string | null;
  sent_at: string | null;
  signed_at: string | null;
  cancellation_deadline: string | null;
  cancellation_window: 'open' | 'closed' | 'not_applicable';
  cancelled_at: string | null;
  expires_at: string | null;
  created_at: string | null;
}

interface AgreementsData {
  archived: boolean;
  agreements: AgreementRow[];
  templates: Array<{ id: string; name: string; version: string }>;
  engagements: Array<{ id: string; service_type: string; fee_terms: 'none' | 'draft' | 'locked'; fee_terms_agreement_id: string | null }>;
}

interface PortalAccess {
  linked: boolean;
  archived: boolean;
  invites: Array<{ id: string; state: 'open' | 'used' | 'revoked' | 'expired'; created_at: string; expires_at: string; used_at: string | null; revoked_at: string | null }>;
}

const STATUS_VARIANT: Record<string, BadgeVariant> = {
  draft: 'default',
  pending: 'warning',
  signed: 'success',
  cancelled: 'danger',
  expired: 'default',
};

const SERVICE_LABEL: Record<string, string> = {
  credit_restoration: 'Credit restoration',
  credit_audit: 'Credit audit',
};

type SendError = {
  message: string;
  reviseLink: boolean;
  feeTermsLink: boolean;
  companyDetailsLink: boolean;
  clientAddressLink: boolean;
  templatesLink: boolean;
};

const withTime = (value: string | null) => formatDate(value, undefined, true);

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return response.json().catch(() => ({}));
}

export function AgreementsTab({ clientId, canSend, canInvite }: { clientId: string; canSend: boolean; canInvite: boolean }) {
  const [data, setData] = React.useState<AgreementsData | null>(null);
  const [access, setAccess] = React.useState<PortalAccess | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [engagementId, setEngagementId] = React.useState('');
  const [templateId, setTemplateId] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [sendError, setSendError] = React.useState<SendError | null>(null);
  const [inviteBusy, setInviteBusy] = React.useState(false);
  const [emailLink, setEmailLink] = React.useState(true);
  const [inviteLink, setInviteLink] = React.useState<string | null>(null);
  const [inviteError, setInviteError] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try {
      const [agreementsResponse, accessResponse] = await Promise.all([
        fetch(`/api/workspace/clients/${clientId}/agreements`),
        fetch(`/api/workspace/clients/${clientId}/portal-invite`),
      ]);
      if (agreementsResponse.ok) {
        const next = (await agreementsResponse.json()) as AgreementsData;
        setData(next);
        setEngagementId((current) => current || next.engagements[0]?.id || '');
        setTemplateId((current) => current || next.templates[0]?.id || '');
      }
      if (accessResponse.ok) setAccess((await accessResponse.json()) as PortalAccess);
    } catch {
      toast.error('Could not load agreements for this client');
    } finally {
      setLoading(false);
    }
  }, [clientId]);

  React.useEffect(() => {
    void load();
  }, [load]);

  const send = async () => {
    setSending(true);
    setSendError(null);
    try {
      const response = await fetch('/api/workspace/agreements', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'agreement', clientId, templateId, serviceEngagementId: engagementId }),
      });
      if (!response.ok) {
        const body = await readJson(response);
        const message = typeof body.error === 'string' ? body.error : 'The agreement could not be sent. Try again.';
        toast.error(message);
        setSendError({
          message,
          reviseLink: body.code === 'FEE_TERMS_LOCKED_TO_OTHER_AGREEMENT',
          feeTermsLink: body.code === 'FEE_TERMS_REQUIRED',
          companyDetailsLink: body.code === 'COMPANY_DETAILS_REQUIRED',
          clientAddressLink: body.code === 'CLIENT_ADDRESS_REQUIRED',
          templatesLink: body.code === 'AGREEMENT_PLACEHOLDER_UNKNOWN',
        });
        return;
      }
      toast.success('Agreement sent. The client can sign it in the portal.');
      await load();
    } catch {
      toast.error('Network error. The agreement may not have been sent.');
      setSendError({
        message: 'Network error. Check your connection and try again.',
        reviseLink: false,
        feeTermsLink: false,
        companyDetailsLink: false,
        clientAddressLink: false,
        templatesLink: false,
      });
    } finally {
      setSending(false);
    }
  };

  const invite = async () => {
    setInviteBusy(true);
    setInviteError(null);
    setInviteLink(null);
    try {
      const response = await fetch(`/api/workspace/clients/${clientId}/portal-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ send_email: emailLink }),
      });
      const body = await readJson(response);
      if (!response.ok) {
        const message = typeof body.error === 'string' ? body.error : 'The invite could not be created. Try again.';
        toast.error(message);
        setInviteError(message);
        return;
      }
      setInviteLink(typeof body.invite_url === 'string' ? body.invite_url : null);
      if (emailLink) {
        if (body.email_sent) toast.success('Invite emailed to the client');
        else toast.error('The invite was created but the email did not send. Copy the link instead.');
      } else {
        toast.success('Invite created. Copy the link below.');
      }
      await load();
    } catch {
      toast.error('Network error. The invite may not have been created.');
      setInviteError('Network error. Check your connection and try again.');
    } finally {
      setInviteBusy(false);
    }
  };

  const revoke = async () => {
    setInviteBusy(true);
    setInviteError(null);
    try {
      const response = await fetch(`/api/workspace/clients/${clientId}/portal-invite`, { method: 'DELETE' });
      if (!response.ok) {
        toast.error('The invite could not be revoked. Try again.');
        setInviteError('The invite could not be revoked. Try again.');
        return;
      }
      setInviteLink(null);
      toast.success('Invite revoked. The link no longer works.');
      await load();
    } catch {
      toast.error('Network error. The invite may still be active.');
      setInviteError('Network error. Check your connection and try again.');
    } finally {
      setInviteBusy(false);
    }
  };

  const copyLink = async () => {
    if (!inviteLink) return;
    try {
      await navigator.clipboard.writeText(inviteLink);
      toast.success('Link copied');
    } catch {
      toast.error('Copy failed. Select the link and copy it manually.');
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <Loader2 aria-label="Loading agreements" className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!data) {
    return <p className="text-sm text-muted-foreground text-center py-8">Agreements are unavailable for this client.</p>;
  }

  const selectedEngagement = data.engagements.find((engagement) => engagement.id === engagementId);
  const billingHref = `/workspace/clients/${clientId}/billing`;
  const overviewHref = `/workspace/clients/${clientId}/overview`;
  const openInvite = access?.invites.find((entry) => entry.state === 'open') ?? null;
  const archived = data.archived;

  return (
    <div className="space-y-6">
      <Card className="bg-card border border-border">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Send aria-hidden="true" className="h-4 w-4 text-secondary" />
            Send agreement
          </CardTitle>
          <CardDescription>The CROA agreement is filled in from the template and this engagement&apos;s fee terms.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {archived ? (
            <p className="text-sm text-muted-foreground">This client is archived. Restore it to send an agreement.</p>
          ) : data.engagements.length === 0 ? (
            <p className="text-sm text-muted-foreground">This client has no active service engagement yet. Open one from the stage controls first.</p>
          ) : data.templates.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No active agreement template. Create one in <Link className="text-secondary underline" href="/workspace/agreements">Agreement templates</Link>.
            </p>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <label htmlFor="agreement-engagement" className="text-sm font-medium">Engagement</label>
                  <Select
                    id="agreement-engagement"
                    value={engagementId}
                    onChange={(event) => setEngagementId(event.target.value)}
                    options={data.engagements.map((engagement) => ({ value: engagement.id, label: SERVICE_LABEL[engagement.service_type] ?? engagement.service_type }))}
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="agreement-template" className="text-sm font-medium">Template</label>
                  <Select
                    id="agreement-template"
                    value={templateId}
                    onChange={(event) => setTemplateId(event.target.value)}
                    options={data.templates.map((template) => ({ value: template.id, label: `${template.name} (v${template.version})` }))}
                  />
                </div>
              </div>
              {selectedEngagement?.fee_terms === 'none' && (
                <p className="text-sm text-warning">
                  This engagement has no fee terms yet. <Link className="underline" href={billingHref}>Set the prices on the Billing tab</Link> before sending.
                </p>
              )}
              {selectedEngagement?.fee_terms === 'locked' && (
                <p className="text-sm text-muted-foreground">
                  The fee terms are locked to a signed agreement. To send a new agreement, first use <Link className="text-secondary underline" href={billingHref}>Revise prices</Link> on the Billing tab.
                </p>
              )}
              {sendError && (
                <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  <p>{sendError.message}</p>
                  {sendError.reviseLink && (
                    <p className="mt-1">Open the <Link className="font-medium underline" href={billingHref}>Billing tab</Link> and choose &quot;Revise prices (new agreement)&quot;, then send again.</p>
                  )}
                  {sendError.feeTermsLink && (
                    <p className="mt-1">Set this client&apos;s prices on the <Link className="font-medium underline" href={billingHref}>Billing tab</Link>, then send again.</p>
                  )}
                  {sendError.companyDetailsLink && (
                    <p className="mt-1">Add your business address and phone in <Link className="font-medium underline" href="/workspace/settings/company">Company Details</Link>, then send again.</p>
                  )}
                  {sendError.clientAddressLink && (
                    <p className="mt-1">Edit this client&apos;s mailing address on the <Link className="font-medium underline" href={overviewHref}>Overview tab</Link>, then send again.</p>
                  )}
                  {sendError.templatesLink && (
                    <p className="mt-1">Update the template in <Link className="font-medium underline" href="/workspace/agreements">Agreement templates</Link>, then send again.</p>
                  )}
                </div>
              )}
              <div className="flex justify-end">
                <Button onClick={() => void send()} disabled={!canSend || sending || !engagementId || !templateId}>
                  {sending && <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin mr-2" />}
                  Send agreement
                </Button>
              </div>
              {!canSend && <p className="text-xs text-muted-foreground">You can view agreements but not send them.</p>}
            </>
          )}
        </CardContent>
      </Card>

      <Card className="bg-card border border-border">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <FileSignature aria-hidden="true" className="h-4 w-4 text-secondary" />
            Agreements
          </CardTitle>
          <CardDescription>The client may cancel within 3 business days of signing (CROA). Disputes and billing wait until the window closes.</CardDescription>
        </CardHeader>
        <CardContent>
          {data.agreements.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-6">No agreements sent yet.</p>
          ) : (
            <ul className="divide-y divide-border">
              {data.agreements.map((agreement) => (
                <li key={agreement.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1 text-sm">
                    <p className="font-medium">
                      {agreement.template_name ?? 'Agreement'}
                      {agreement.template_version ? <span className="text-muted-foreground"> v{agreement.template_version}</span> : null}
                    </p>
                    <p className="text-muted-foreground">
                      Sent {withTime(agreement.sent_at ?? agreement.created_at)}
                      {agreement.status === 'pending' && agreement.expires_at ? ` · expires ${withTime(agreement.expires_at)}` : ''}
                      {agreement.signed_at ? ` · signed ${withTime(agreement.signed_at)}` : ''}
                      {agreement.cancelled_at ? ` · cancelled ${withTime(agreement.cancelled_at)}` : ''}
                    </p>
                    {agreement.cancellation_window === 'open' && (
                      <p className="text-warning">Cancellation window open until {withTime(agreement.cancellation_deadline)}</p>
                    )}
                    {agreement.cancellation_window === 'closed' && (
                      <p className="text-muted-foreground">Cancellation window closed {withTime(agreement.cancellation_deadline)}</p>
                    )}
                  </div>
                  <Badge variant={STATUS_VARIANT[agreement.status] ?? 'default'} className="self-start capitalize">{agreement.status}</Badge>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card className="bg-card border border-border">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <KeyRound aria-hidden="true" className="h-4 w-4 text-secondary" />
            Portal access
          </CardTitle>
          <CardDescription>Invite links work once and expire after 7 days. The account uses the client&apos;s email on file.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!access ? (
            <p className="text-sm text-muted-foreground">Portal access is unavailable.</p>
          ) : access.linked ? (
            <p className="text-sm"><Badge variant="success">Active</Badge> <span className="ml-2 text-muted-foreground">This client has a portal account.</span></p>
          ) : access.archived ? (
            <p className="text-sm text-muted-foreground">This client is archived. Restore it to invite it to the portal.</p>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">
                {openInvite ? `An invite is waiting. It expires ${withTime(openInvite.expires_at)}.` : 'No open invite.'}
              </p>
              {canInvite && (
                <>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" className="h-4 w-4 accent-secondary" checked={emailLink} onChange={(event) => setEmailLink(event.target.checked)} />
                    Email the link to the client
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => void invite()} disabled={inviteBusy}>
                      {inviteBusy && <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin mr-2" />}
                      {openInvite ? 'Resend invite' : 'Invite to Portal'}
                    </Button>
                    {openInvite && (
                      <Button variant="outline" onClick={() => void revoke()} disabled={inviteBusy}>Revoke invite</Button>
                    )}
                  </div>
                </>
              )}
              {inviteLink && (
                <div className="space-y-1">
                  <label htmlFor="portal-invite-link" className="text-sm font-medium">Invite link (shown once)</label>
                  <div className="flex gap-2">
                    <input id="portal-invite-link" readOnly value={inviteLink} onFocus={(event) => event.target.select()} className="h-10 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm" />
                    <Button variant="outline" onClick={() => void copyLink()} aria-label="Copy invite link">
                      <Copy aria-hidden="true" className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              )}
              {inviteError && <p role="alert" className="text-sm text-destructive">{inviteError}</p>}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
