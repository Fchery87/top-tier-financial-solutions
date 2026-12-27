'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import {
  Mail,
  Phone,
  MapPin,
  UserCheck,
  Save,
  Loader2,
  CheckCircle2,
  Lightbulb,
  AlertTriangle,
  TrendingUp,
  TrendingDown,
  Upload,
  Scale,
  CheckSquare,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import type {
  ClientDetail,
  CreditAnalysis,
  ClientReadiness,
  ScoreHistory,
  Dispute,
  CreditReport,
  Task,
} from './types';
import type { ChecklistCardsProps } from '@/lib/client-workspace/checklist-types';
import { ChecklistCards } from './ChecklistCards';
import { FeedList } from './CommunicationsFeed';
import type { FeedEntry } from '@/lib/communications-feed';
import { statusOptions, getScoreColor, formatDate } from './types';

interface OverviewTabProps {
  client: ClientDetail;
  clientId: string;
  latestAnalysis: CreditAnalysis | null;
  readiness: ClientReadiness | null;
  scoreHistory: ScoreHistory[];
  negativeItemsCount: number;
  disputes: Dispute[];
  creditReports: CreditReport[];
  clientTasks: Task[];
  /** Onboarding and required-documents checklists; omitted when the page could not build them. */
  checklists?: ChecklistCardsProps;
  /** The latest communications (up to five), loaded on the server; omitted when they could not be loaded. */
  recentCommunications?: FeedEntry[];
  /** Team members the client can be assigned to; empty hides the choice. */
  assignableStaff?: Array<{ id: string; name: string }>;
  /**
   * Date of birth and SSN last 4 for the edit form, loaded only for a viewer with clients:write. Omitted for read-only
   * viewers, so the page never decrypts or ships them and the form hides those two fields.
   */
  editableIdentity?: EditableIdentity | null;
}

export interface EditableIdentity {
  date_of_birth: string | null;
  ssn_last_4: string | null;
}

/** The contact card's editable fields, exactly what PUT /api/workspace/clients/[id] accepts. */
interface ContactForm {
  first_name: string;
  last_name: string;
  email: string;
  phone: string;
  street_address: string;
  city: string;
  state: string;
  zip_code: string;
  date_of_birth: string;
  ssn_last_4: string;
  status: string;
  notes: string;
  assigned_to: string;
}

function toContactForm(client: ClientDetail, identity?: EditableIdentity | null): ContactForm {
  return {
    first_name: client.first_name ?? '',
    last_name: client.last_name ?? '',
    email: client.email ?? '',
    phone: client.phone ?? '',
    street_address: client.street_address ?? '',
    city: client.city ?? '',
    state: client.state ?? '',
    zip_code: client.zip_code ?? '',
    date_of_birth: identity?.date_of_birth ?? '',
    ssn_last_4: identity?.ssn_last_4 ?? '',
    status: client.status ?? 'active',
    notes: client.notes ?? '',
    assigned_to: client.assigned_to ?? '',
  };
}

/** Only editable fields go out; a cleared optional field is sent as null (a blank DOB input is ''). */
export function toContactPayload(form: ContactForm, includeIdentity = true, preserveUnreadableNotes = false) {
  const orNull = (value: string) => (value.trim() === '' ? null : value.trim());
  // Without the loaded identity the form never saw DOB or SSN, so it must not send a blank that would clear them.
  const identity = includeIdentity
    ? { date_of_birth: orNull(form.date_of_birth), ssn_last_4: orNull(form.ssn_last_4) }
    : {};
  const notes = orNull(form.notes);
  return {
    first_name: form.first_name.trim(),
    last_name: form.last_name.trim(),
    email: form.email.trim(),
    phone: orNull(form.phone),
    street_address: orNull(form.street_address),
    city: orNull(form.city),
    state: orNull(form.state),
    zip_code: orNull(form.zip_code),
    ...identity,
    status: form.status,
    // Do not wipe an unreadable stored note when saving another field unless staff typed a replacement.
    ...(preserveUnreadableNotes && notes === null ? {} : { notes }),
    assigned_to: orNull(form.assigned_to),
  };
}

const fieldClass = 'w-full h-10 px-3 rounded-md border border-input bg-background text-sm';

export function OverviewTab({
  client,
  clientId,
  latestAnalysis,
  readiness,
  scoreHistory,
  negativeItemsCount,
  disputes,
  creditReports,
  clientTasks,
  checklists,
  recentCommunications,
  assignableStaff = [],
  editableIdentity = null,
}: OverviewTabProps) {
  const router = useRouter();
  const [sendingNudge, setSendingNudge] = React.useState(false);
  const [editMode, setEditMode] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [form, setForm] = React.useState<ContactForm>(() => toContactForm(client, editableIdentity));
  const [clearUnreadableNote, setClearUnreadableNote] = React.useState(false);
  const fieldId = React.useId();
  const id = (name: string) => `${fieldId}-${name}`;
  const set = (key: keyof ContactForm) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((current) => ({ ...current, [key]: event.target.value }));

  // router.refresh() keeps this component mounted, so take new server data when it arrives (and drop an abandoned edit).
  React.useEffect(() => {
    if (!editMode) {
      setForm(toContactForm(client, editableIdentity));
      setClearUnreadableNote(false);
    }
  }, [client, editableIdentity, editMode]);

  const assigneeName = assignableStaff.find((member) => member.id === client.assigned_to)?.name;
  const address = [client.street_address, [client.city, client.state].filter(Boolean).join(', '), client.zip_code]
    .filter(Boolean)
    .join(' ');

  const completedTasks = clientTasks.filter((t) => t.status === 'done').length;

  const onSendNudge = async () => {
    setSendingNudge(true);
    try {
      const response = await fetch(`/api/workspace/clients/${clientId}/nudge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'waiting_on_client' }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        toast.error(data.error || 'Failed to send reminder');
      }
    } catch (error) {
      console.error('Error sending reminder:', error);
      toast.error('Failed to send reminder');
    } finally {
      setSendingNudge(false);
    }
  };

  const handleSave = async () => {
    if (!form.first_name.trim() || !form.last_name.trim() || !form.email.trim()) {
      toast.error('First name, last name and email are required');
      return;
    }
    if (editableIdentity && form.ssn_last_4 && !/^\d{4}$/.test(form.ssn_last_4)) {
      toast.error('SSN last 4 must be exactly 4 digits');
      return;
    }
    setSaving(true);
    try {
      const response = await fetch(`/api/workspace/clients/${clientId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toContactPayload(form, Boolean(editableIdentity), Boolean(client.notes_unreadable) && !clearUnreadableNote)),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string };
        toast.error(data.error || 'Failed to save the contact details');
        return;
      }
      toast.success('Contact details saved');
      setEditMode(false);
      setClearUnreadableNote(false);
      router.refresh();
    } catch {
      toast.error('Failed to save the contact details');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6">
    {checklists && <ChecklistCards {...checklists} />}
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
      <div className="space-y-6">
        <Card className="bg-card border border-border">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle className="text-sm font-semibold">Contact Information</CardTitle>
            {!editMode ? (
              <Button variant="ghost" size="sm" onClick={() => setEditMode(true)}>Edit</Button>
            ) : (
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" onClick={() => setEditMode(false)} disabled={saving}>Cancel</Button>
                <Button size="sm" onClick={handleSave} disabled={saving} aria-label="Save contact details">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                </Button>
              </div>
            )}
          </CardHeader>
          <CardContent className="space-y-4">
            {editMode ? (
              <>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor={id('first')} className="text-sm font-medium">First name</label>
                    <Input id={id('first')} value={form.first_name} onChange={set('first_name')} />
                  </div>
                  <div>
                    <label htmlFor={id('last')} className="text-sm font-medium">Last name</label>
                    <Input id={id('last')} value={form.last_name} onChange={set('last_name')} />
                  </div>
                </div>
                <div>
                  <label htmlFor={id('email')} className="text-sm font-medium">Email</label>
                  <Input id={id('email')} type="email" value={form.email} onChange={set('email')} />
                </div>
                <div>
                  <label htmlFor={id('phone')} className="text-sm font-medium">Phone</label>
                  <Input id={id('phone')} value={form.phone} onChange={set('phone')} />
                </div>
                <div>
                  <label htmlFor={id('street')} className="text-sm font-medium">Street address</label>
                  <Input id={id('street')} value={form.street_address} onChange={set('street_address')} />
                </div>
                <div className="grid grid-cols-6 gap-4">
                  <div className="col-span-6 sm:col-span-3">
                    <label htmlFor={id('city')} className="text-sm font-medium">City</label>
                    <Input id={id('city')} value={form.city} onChange={set('city')} />
                  </div>
                  <div className="col-span-2 sm:col-span-1">
                    <label htmlFor={id('state')} className="text-sm font-medium">State</label>
                    <Input id={id('state')} value={form.state} onChange={set('state')} maxLength={2} />
                  </div>
                  <div className="col-span-4 sm:col-span-2">
                    <label htmlFor={id('zip')} className="text-sm font-medium">ZIP code</label>
                    <Input id={id('zip')} value={form.zip_code} onChange={set('zip_code')} maxLength={10} />
                  </div>
                </div>
                {editableIdentity && (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor={id('dob')} className="text-sm font-medium">Date of birth</label>
                    <Input id={id('dob')} type="date" value={form.date_of_birth} onChange={set('date_of_birth')} />
                  </div>
                  <div>
                    <label htmlFor={id('ssn')} className="text-sm font-medium">SSN last 4</label>
                    <Input
                      id={id('ssn')}
                      inputMode="numeric"
                      maxLength={4}
                      value={form.ssn_last_4}
                      onChange={(event) => setForm((current) => ({ ...current, ssn_last_4: event.target.value.replace(/\D/g, '').slice(0, 4) }))}
                    />
                  </div>
                </div>
                )}
                <div>
                  <label htmlFor={id('status')} className="text-sm font-medium">Status</label>
                  <select id={id('status')} value={form.status} onChange={set('status')} className={fieldClass}>
                    {statusOptions.map((s) => <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)}</option>)}
                  </select>
                </div>
                {assignableStaff.length > 0 && (
                  <div>
                    <label htmlFor={id('assignee')} className="text-sm font-medium">Assigned staff</label>
                    <select id={id('assignee')} value={form.assigned_to} onChange={set('assigned_to')} className={fieldClass}>
                      <option value="">Unassigned</option>
                      {assignableStaff.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
                    </select>
                  </div>
                )}
                <div>
                  <label htmlFor={id('notes')} className="text-sm font-medium">Notes</label>
                  <textarea
                    id={id('notes')}
                    value={form.notes}
                    onChange={(event) => {
                      set('notes')(event);
                      if (clearUnreadableNote && event.target.value.trim() !== '') {
                        setClearUnreadableNote(false);
                      }
                    }}
                    aria-describedby={client.notes_unreadable ? id('notes-hint') : undefined}
                    className="w-full min-h-[80px] px-3 py-2 text-sm rounded-md border border-input bg-background"
                  />
                  {client.notes_unreadable && (
                    <div className="mt-2 space-y-2">
                      <p id={id('notes-hint')} className="text-xs text-muted-foreground">
                        The saved note could not be read. Leave this blank to keep it, or type a new note to replace it.
                      </p>
                      <label htmlFor={id('clear-notes')} className="inline-flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
                        <input
                          id={id('clear-notes')}
                          type="checkbox"
                          checked={clearUnreadableNote}
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setClearUnreadableNote(checked);
                            if (checked) {
                              setForm((current) => ({ ...current, notes: '' }));
                            }
                          }}
                          className="h-4 w-4 rounded border border-input bg-background"
                        />
                        <span>Clear saved note</span>
                      </label>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center gap-3 text-sm">
                  <Mail className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                  <span>{client.email}</span>
                </div>
                <div className="flex items-center gap-3 text-sm">
                  <Phone className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                  <span>{client.phone || 'No phone number'}</span>
                </div>
                <div className="flex items-center gap-3 text-sm">
                  <MapPin className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                  <span>{address || 'No address on file'}</span>
                </div>
                <div className="flex items-center gap-3 text-sm">
                  <UserCheck className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                  <span>{assigneeName ? `Assigned to ${assigneeName}` : client.assigned_to ? 'Assigned' : 'Unassigned'}</span>
                </div>
                {client.notes ? (
                  <div className="pt-2 border-t border-border">
                    <p className="text-sm text-muted-foreground">{client.notes}</p>
                  </div>
                ) : client.notes_unreadable ? (
                  <div className="pt-2 border-t border-border">
                    <p className="text-sm text-muted-foreground">The saved note could not be read.</p>
                  </div>
                ) : null}
              </>
            )}
          </CardContent>
        </Card>

        {readiness?.at_risk && (
          <div className="flex flex-col gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive sm:flex-row sm:items-center sm:justify-between">
            <span className="flex items-center gap-2 font-medium">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              {readiness.waiting_on_client_days !== null
                ? `Waiting on client for ${readiness.waiting_on_client_days} day${readiness.waiting_on_client_days === 1 ? '' : 's'}`
                : 'Client at risk'}
            </span>
            <Button variant="outline" size="sm" onClick={onSendNudge} disabled={sendingNudge}>
              {sendingNudge ? <Loader2 className="w-3 h-3 animate-spin mr-1" /> : <Mail className="w-3 h-3 mr-1" />}
              Send reminder
            </Button>
          </div>
        )}
      </div>

      <div className="lg:col-span-2 space-y-6">
        <Card className="bg-card border border-border">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-semibold">Credit Scores</CardTitle>
            <CardDescription>
              {latestAnalysis ? `Last updated ${formatDate(latestAnalysis.created_at)}` : 'No analysis available'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {latestAnalysis ? (
              <div className="grid grid-cols-3 gap-4">
                <div className="text-center p-4 rounded-lg bg-muted/50">
                  <p className="text-sm text-muted-foreground mb-1">TransUnion</p>
                  <p className={`font-display text-4xl font-light tabular-nums ${getScoreColor(latestAnalysis.score_transunion)}`}>
                    {latestAnalysis.score_transunion || '—'}
                  </p>
                </div>
                <div className="text-center p-4 rounded-lg bg-muted/50">
                  <p className="text-sm text-muted-foreground mb-1">Experian</p>
                  <p className={`font-display text-4xl font-light tabular-nums ${getScoreColor(latestAnalysis.score_experian)}`}>
                    {latestAnalysis.score_experian || '—'}
                  </p>
                </div>
                <div className="text-center p-4 rounded-lg bg-muted/50">
                  <p className="text-sm text-muted-foreground mb-1">Equifax</p>
                  <p className={`font-display text-4xl font-light tabular-nums ${getScoreColor(latestAnalysis.score_equifax)}`}>
                    {latestAnalysis.score_equifax || '—'}
                  </p>
                </div>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground text-center py-6">
                Upload a credit report to see scores and analysis.
              </p>
            )}
          </CardContent>
        </Card>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
          <Card className="bg-card border border-border">
            <CardContent className="p-4 text-center">
              <Upload className="w-5 h-5 mx-auto mb-2 text-muted-foreground" />
              <p className="font-display text-3xl font-light tabular-nums">{creditReports.length}</p>
              <p className="text-xs text-muted-foreground">Reports Uploaded</p>
            </CardContent>
          </Card>
          <Card className="bg-card border border-border">
            <CardContent className="p-4 text-center">
              <Scale className="w-5 h-5 mx-auto mb-2 text-secondary" />
              <p className="font-display text-3xl font-light tabular-nums">{disputes.length}</p>
              <p className="text-xs text-muted-foreground">Disputes Sent</p>
            </CardContent>
          </Card>
          <Card className="bg-card border border-border">
            <CardContent className="p-4 text-center">
              <AlertTriangle className="w-5 h-5 mx-auto mb-2 text-destructive" />
              <p className="font-display text-3xl font-light tabular-nums">{negativeItemsCount}</p>
              <p className="text-xs text-muted-foreground">Items Flagged</p>
            </CardContent>
          </Card>
          <Card className="bg-card border border-border">
            <CardContent className="p-4 text-center">
              <CheckSquare className="w-5 h-5 mx-auto mb-2 text-success" />
              <p className="font-display text-3xl font-light tabular-nums">{completedTasks}</p>
              <p className="text-xs text-muted-foreground">Tasks Completed</p>
            </CardContent>
          </Card>
        </div>

        {recentCommunications && (
          <Card className="bg-card border border-border">
            <CardHeader className="flex flex-row items-center justify-between gap-2 pb-2">
              <div>
                <CardTitle className="text-sm font-semibold">Recent communications</CardTitle>
                <CardDescription>The latest messages, emails and requests</CardDescription>
              </div>
              <Link href={`/workspace/clients/${clientId}/messages`} className="text-xs text-secondary underline-offset-4 hover:underline">
                View all
              </Link>
            </CardHeader>
            <CardContent>
              {recentCommunications.length === 0 ? (
                <p className="text-sm text-muted-foreground">No communications yet.</p>
              ) : (
                <FeedList entries={recentCommunications} label="Recent communications" />
              )}
            </CardContent>
          </Card>
        )}

        {latestAnalysis?.recommendations && latestAnalysis.recommendations.length > 0 && (
          <Card className="bg-card border border-border">
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <Lightbulb className="h-4 w-4 text-secondary" />
                Recommendations
              </CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2">
                {latestAnalysis.recommendations.slice(0, 3).map((rec, index) => (
                  <li key={index} className="flex items-start gap-3 p-2 rounded-lg bg-muted/50">
                    <CheckCircle2 className="w-4 h-4 text-secondary flex-shrink-0 mt-0.5" />
                    <span className="text-sm">{rec}</span>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}

        {scoreHistory.length > 0 && (
          <Card className="bg-card border border-border">
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <TrendingUp className="h-4 w-4 text-success" />
                Score Progress
              </CardTitle>
              <CardDescription>Credit score changes over time</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                <div className="h-48 flex items-end gap-1">
                  {scoreHistory.slice(-12).map((entry, index) => {
                    const maxScore = 850;
                    const score = entry.average_score || 0;
                    const heightPercent = (score / maxScore) * 100;
                    const prevScore = index > 0 ? (scoreHistory.slice(-12)[index - 1]?.average_score || 0) : score;
                    const isImprovement = score > prevScore;

                    return (
                      <div key={entry.id} className="flex-1 flex flex-col items-center gap-1">
                        <div
                          className={`w-full rounded-t transition-all ${isImprovement ? 'bg-success' : score < prevScore ? 'bg-destructive' : 'bg-secondary'}`}
                          style={{ height: `${heightPercent}%`, minHeight: '4px' }}
                          title={`${score} - ${formatDate(entry.recorded_at)}`}
                        />
                        <span className="text-[10px] text-muted-foreground">
                          {formatDate(entry.recorded_at, { month: 'short' })}
                        </span>
                      </div>
                    );
                  })}
                </div>
                {scoreHistory.length >= 2 && (
                  <div className="flex items-center justify-between p-3 rounded-lg bg-muted/50">
                    <div>
                      <p className="text-sm font-medium">Score Change</p>
                      <p className="text-xs text-muted-foreground">
                        From {scoreHistory[0]?.average_score || '—'} to {scoreHistory[scoreHistory.length - 1]?.average_score || '—'}
                      </p>
                    </div>
                    <div className={`flex items-center gap-1 font-display text-2xl font-light tabular-nums ${
                      (scoreHistory[scoreHistory.length - 1]?.average_score || 0) > (scoreHistory[0]?.average_score || 0) ? 'text-success' : 'text-destructive'
                    }`}>
                      {(scoreHistory[scoreHistory.length - 1]?.average_score || 0) > (scoreHistory[0]?.average_score || 0) ? (
                        <TrendingUp className="w-5 h-5" />
                      ) : (
                        <TrendingDown className="w-5 h-5" />
                      )}
                      {Math.abs((scoreHistory[scoreHistory.length - 1]?.average_score || 0) - (scoreHistory[0]?.average_score || 0))} pts
                    </div>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
    </div>
  );
}
