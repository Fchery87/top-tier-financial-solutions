'use client';

import * as React from 'react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Bell, Loader2 } from 'lucide-react';

interface Preferences {
  email_enabled: boolean;
  messaging_emails: boolean;
  dispute_updates: boolean;
  progress_reports: boolean;
  marketing_emails: boolean;
  preferred_frequency: 'immediate' | 'daily' | 'weekly';
}

const TOGGLES: Array<{ key: Exclude<keyof Preferences, 'preferred_frequency'>; label: string; hint: string }> = [
  { key: 'email_enabled', label: 'Email notifications', hint: 'Turn off to stop all optional emails.' },
  { key: 'messaging_emails', label: 'New messages', hint: 'When our team writes to you.' },
  { key: 'dispute_updates', label: 'Dispute updates', hint: 'When a bureau responds or a round moves.' },
  { key: 'progress_reports', label: 'Progress reports', hint: 'Periodic summaries of your results.' },
  { key: 'marketing_emails', label: 'News and offers', hint: 'Occasional updates from our firm.' },
];

/** Notification preferences over /api/portal/notification-preferences. */
export default function PortalNotificationPreferences() {
  const [prefs, setPrefs] = React.useState<Preferences | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [status, setStatus] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch('/api/portal/notification-preferences');
        if (!response.ok) throw new Error();
        const body = await response.json();
        if (!cancelled) setPrefs(body.preferences);
      } catch {
        if (!cancelled) setError('We could not load your preferences. Please refresh in a moment.');
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!prefs) return;
    setSaving(true);
    setStatus(null);
    setError(null);
    try {
      const response = await fetch('/api/portal/notification-preferences', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email_enabled: prefs.email_enabled,
          messaging_emails: prefs.messaging_emails,
          dispute_updates: prefs.dispute_updates,
          progress_reports: prefs.progress_reports,
          marketing_emails: prefs.marketing_emails,
          preferred_frequency: prefs.preferred_frequency,
        }),
      });
      if (!response.ok) throw new Error();
      setPrefs((await response.json()).preferences);
      setStatus('Saved');
    } catch {
      setError('Your preferences were not saved. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="bg-card/80 border-border/50">
      <CardHeader>
        <CardTitle className="font-display text-xl flex items-center gap-2">
          <Bell className="h-5 w-5 text-secondary" aria-hidden="true" />
          Notifications
        </CardTitle>
        <CardDescription>Legal notices about your agreement and billing are always sent.</CardDescription>
      </CardHeader>
      <CardContent>
        {!prefs ? (
          error ? <p role="alert" className="text-sm text-destructive">{error}</p> : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading</p>
          )
        ) : (
          <form onSubmit={save} className="space-y-4">
            <ul className="space-y-3">
              {TOGGLES.map((toggle) => (
                <li key={toggle.key} className="flex items-start gap-3">
                  <input
                    id={`pref-${toggle.key}`}
                    type="checkbox"
                    checked={prefs[toggle.key]}
                    onChange={(event) => setPrefs({ ...prefs, [toggle.key]: event.target.checked })}
                    aria-describedby={`pref-${toggle.key}-hint`}
                    className="mt-1 h-4 w-4"
                  />
                  <span className="text-sm">
                    <label htmlFor={`pref-${toggle.key}`} className="block font-medium text-foreground">{toggle.label}</label>
                    <span id={`pref-${toggle.key}-hint`} className="block text-xs text-muted-foreground">{toggle.hint}</span>
                  </span>
                </li>
              ))}
            </ul>
            <div>
              <label htmlFor="pref-frequency" className="text-sm font-medium">How often</label>
              <select
                id="pref-frequency"
                value={prefs.preferred_frequency}
                onChange={(event) => setPrefs({ ...prefs, preferred_frequency: event.target.value as Preferences['preferred_frequency'] })}
                className="mt-1 h-11 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="immediate">As it happens</option>
                <option value="daily">Daily summary</option>
                <option value="weekly">Weekly summary</option>
              </select>
            </div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
                Save preferences
              </Button>
              {status && <span role="status" className="text-sm text-success">{status}</span>}
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
