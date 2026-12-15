'use client';

import * as React from 'react';
import { Copy, Loader2, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Badge } from '@/components/ui/Badge';

interface TeamInvite {
  id: string;
  email: string;
  role: string;
  state: 'open' | 'used' | 'revoked' | 'expired';
  created_at: string;
  expires_at: string;
}

const ROLE_OPTIONS = [
  { value: 'staff', label: 'Staff' },
  { value: 'admin', label: 'Admin' },
];

const STATE_VARIANT = { open: 'warning', used: 'success', revoked: 'default', expired: 'default' } as const;

const formatTime = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
};

/** Invite Team Member: open sign-up is closed, so new staff and admins join through a single-use link. */
export function TeamInvitePanel() {
  const [invites, setInvites] = React.useState<TeamInvite[]>([]);
  const [email, setEmail] = React.useState('');
  const [role, setRole] = React.useState('staff');
  const [sendEmail, setSendEmail] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  // The one-time link is tied to its invite so revoking that invite removes it.
  const [link, setLink] = React.useState<{ url: string; inviteId: string | null } | null>(null);
  const loadSequence = React.useRef(0);

  const load = React.useCallback(async () => {
    // Only the latest refresh may update the list; an older, slower response would restore revoked invites.
    const sequence = ++loadSequence.current;
    try {
      const response = await fetch('/api/workspace/team/invite');
      if (!response.ok) return;
      const body = (await response.json()) as { invites?: TeamInvite[] };
      if (sequence !== loadSequence.current) return;
      setInvites(Array.isArray(body.invites) ? body.invites : []);
    } catch {
      // The invite form still works; the list just stays empty.
    }
  }, []);

  React.useEffect(() => {
    void load();
  }, [load]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/workspace/team/invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), role, send_email: sendEmail }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = typeof body.error === 'string' && body.error !== 'Invalid request payload' ? body.error : 'Enter a valid email address and role.';
        toast.error(message);
        setError(message);
        return;
      }
      // Replace the shown link only now that a new invite exists; a failed attempt keeps the current one.
      setLink(typeof body.invite_url === 'string' ? { url: body.invite_url, inviteId: typeof body.invite_id === 'string' ? body.invite_id : null } : null);
      setEmail('');
      if (sendEmail && !body.email_sent) toast.error('The invite was created but the email did not send. Copy the link instead.');
      else toast.success(sendEmail ? 'Invite emailed' : 'Invite created. Copy the link below.');
      await load();
    } catch {
      toast.error('Network error. The invite may not have been created.');
      setError('Network error. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    const response = await fetch(`/api/workspace/team/invite/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
    if (!response?.ok) {
      toast.error('The invite could not be revoked.');
      return;
    }
    toast.success('Invite revoked');
    setLink((current) => (current && current.inviteId === id ? null : current));
    await load();
  };

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      toast.success('Link copied');
    } catch {
      toast.error('Copy failed. Select the link and copy it manually.');
    }
  };

  const visible = invites.filter((invite) => invite.state === 'open');

  return (
    <Card>
      <CardHeader className="border-b">
        <CardTitle className="flex items-center gap-2">
          <UserPlus aria-hidden="true" className="h-4 w-4 text-secondary" />
          Invite team member
        </CardTitle>
        <CardDescription>Invites create a staff or admin account. Links work once and expire after 7 days.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 pt-4">
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem_auto] sm:items-end">
          <div className="space-y-1">
            <label htmlFor="team-invite-email" className="text-sm font-medium">Email</label>
            <Input id="team-invite-email" type="email" autoComplete="off" required value={email} onChange={(event) => setEmail(event.target.value)} />
          </div>
          <div className="space-y-1">
            <label htmlFor="team-invite-role" className="text-sm font-medium">Role</label>
            <Select id="team-invite-role" value={role} onChange={(event) => setRole(event.target.value)} options={ROLE_OPTIONS} />
          </div>
          <Button type="submit" disabled={busy || !email.trim()}>
            {busy && <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin mr-2" />}
            Send invite
          </Button>
          <label className="flex items-center gap-2 text-sm sm:col-span-3">
            <input type="checkbox" className="h-4 w-4 accent-secondary" checked={sendEmail} onChange={(event) => setSendEmail(event.target.checked)} />
            Email the link
          </label>
        </form>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {link && (
          <div className="space-y-1">
            <label htmlFor="team-invite-link" className="text-sm font-medium">Invite link (shown once)</label>
            <div className="flex gap-2">
              <input id="team-invite-link" readOnly value={link.url} onFocus={(event) => event.target.select()} className="h-10 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm" />
              <Button variant="outline" type="button" onClick={() => void copy()} aria-label="Copy invite link">
                <Copy aria-hidden="true" className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}
        {visible.length > 0 && (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {visible.map((invite) => (
              <li key={invite.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2 text-sm">
                <div>
                  <p className="font-medium">{invite.email}</p>
                  <p className="text-xs text-muted-foreground">
                    <span className="capitalize">{invite.role}</span> · expires {formatTime(invite.expires_at)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant={STATE_VARIANT[invite.state]}>Pending</Badge>
                  <Button variant="outline" size="sm" onClick={() => void revoke(invite.id)} aria-label={`Revoke invite for ${invite.email}`}>Revoke</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
