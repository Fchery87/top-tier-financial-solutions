'use client';

import * as React from 'react';
import { Building2, CheckCircle2, AlertCircle, Loader2, Save } from 'lucide-react';
import { toast } from 'sonner';
import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Textarea } from '@/components/ui/Textarea';
import { useAdminRole } from '@/contexts/AdminContext';

export function CompanyDetailsForm() {
  const { can } = useAdminRole();
  const canWrite = can('settings:write');

  const [address, setAddress] = React.useState('');
  const [phone, setPhone] = React.useState('');
  const [loading, setLoading] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let active = true;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const response = await fetch('/api/workspace/settings/company');
        if (!response.ok) {
          if (active) setError('Unable to load company details.');
          return;
        }
        const data = (await response.json()) as { address?: string; phone?: string };
        if (active) {
          setAddress(typeof data.address === 'string' ? data.address : '');
          setPhone(typeof data.phone === 'string' ? data.phone : '');
        }
      } catch {
        if (active) setError('Unable to load company details.');
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  async function handleSave(event: React.FormEvent) {
    event.preventDefault();
    if (!canWrite || saving) return;

    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const response = await fetch('/api/workspace/settings/company', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, phone }),
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string; address?: string; phone?: string };
      if (!response.ok) {
        const message = typeof body.error === 'string' ? body.error : 'Unable to save company details. Try again.';
        setError(message);
        toast.error(message);
        return;
      }
      if (typeof body.address === 'string') setAddress(body.address);
      if (typeof body.phone === 'string') setPhone(body.phone);
      setSaved(true);
      toast.success('Company details saved');
    } catch {
      const message = 'Unable to save company details. Check your connection and try again.';
      setError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Configuration"
        title="Company Details"
        description="Manage your firm's mailing address and phone number."
      />

      <Card className="max-w-2xl bg-card border border-border">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base font-semibold">
            <Building2 aria-hidden="true" className="h-4 w-4 text-secondary" />
            Business Contact Information
          </CardTitle>
          <CardDescription>
            These details appear on client agreements and emails. Both are required before sending the standard service agreement.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 aria-label="Loading company details" className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <form onSubmit={handleSave} className="space-y-4">
              {error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
                >
                  <AlertCircle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {saved && !error && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-md border border-success/30 bg-success/10 px-3 py-2 text-sm text-success"
                >
                  <CheckCircle2 aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>Company details saved.</span>
                </div>
              )}

              <div className="space-y-1.5">
                <label htmlFor="company-address" className="block text-sm font-medium text-foreground">
                  Company address
                </label>
                <Textarea
                  id="company-address"
                  rows={4}
                  maxLength={500}
                  value={address}
                  onChange={(event) => {
                    setAddress(event.target.value);
                    setSaved(false);
                  }}
                  disabled={!canWrite || saving}
                  placeholder={'123 Main Street, Suite 400\nNew York, NY 10001'}
                />
                <p className="text-xs text-muted-foreground">
                  Line breaks are preserved when printed on client agreements.
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="company-phone" className="block text-sm font-medium text-foreground">
                  Company phone
                </label>
                <Input
                  id="company-phone"
                  type="tel"
                  maxLength={40}
                  value={phone}
                  onChange={(event) => {
                    setPhone(event.target.value);
                    setSaved(false);
                  }}
                  disabled={!canWrite || saving}
                  placeholder="(555) 123-4567"
                />
              </div>

              {canWrite ? (
                <div className="flex flex-col gap-2 pt-2 sm:flex-row sm:justify-end">
                  <Button type="submit" variant="primary" disabled={saving} className="w-full sm:w-auto">
                    {saving ? (
                      <>
                        <Loader2 aria-hidden="true" className="mr-2 h-4 w-4 animate-spin" />
                        Saving...
                      </>
                    ) : (
                      <>
                        <Save aria-hidden="true" className="mr-2 h-4 w-4" />
                        Save company details
                      </>
                    )}
                  </Button>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  You can view company details, but only users with settings permission can update them.
                </p>
              )}
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
