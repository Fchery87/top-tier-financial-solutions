'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';

export const CONTROL_CLASS = 'flex h-11 w-full rounded-lg border border-input bg-card px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-[invalid=true]:border-destructive';
export const TEXTAREA_CLASS = 'flex min-h-24 w-full rounded-lg border border-input bg-card px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
export const LABEL_CLASS = 'mb-1 block text-sm font-medium';
export const REASON_MAX_LENGTH = 500;

/** Posts JSON to a workspace route; a refusal comes back as its error text, never thrown. */
export async function postJson(url: string, body: unknown): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.ok) return { ok: true };
    const payload = (await response.json().catch(() => null)) as { error?: string } | null;
    return { ok: false, error: payload?.error || 'Could not save. Try again.' };
  } catch {
    return { ok: false, error: 'Could not reach the server. Try again.' };
  }
}

/** Dollars typed by staff to the stored unit (cents), or null when it is not a number. */
export function dollarsToCents(dollars: string): number | null {
  if (dollars.trim() === '') return null;
  const amount = Number(dollars);
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

export function centsToDollars(cents: string | null | undefined): string {
  if (cents === null || cents === undefined || !/^-?\d+$/.test(cents)) return '';
  return (Number(cents) / 100).toFixed(2);
}

/** Error text a field points at through aria-describedby. */
export function FieldError({ id, children }: { id: string; children: React.ReactNode }) {
  return <p id={id} role="alert" className="mt-1 text-sm text-destructive">{children}</p>;
}

export function DialogActions({ label, pendingLabel, disabled, pending, onCancel, onSubmit }: {
  label: string;
  pendingLabel?: string;
  disabled: boolean;
  pending: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  return (
    <>
      <Button variant="outline" className="min-h-11" onClick={onCancel} disabled={pending}>Cancel</Button>
      <Button className="min-h-11" onClick={onSubmit} disabled={disabled || pending} aria-label={label}>
        {pending && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
        {pending && pendingLabel ? pendingLabel : label}
      </Button>
    </>
  );
}

/**
 * Submit guard for the dialogs: a ref blocks a second submit before React re-renders with pending,
 * so a fast double click cannot post twice.
 */
export function useSubmit(run: () => Promise<{ ok: true } | { ok: false; error: string }>, onDone: () => void) {
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const inFlight = React.useRef(false);
  const submit = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(null);
    try {
      const result = await run();
      if (result.ok) onDone();
      else setError(result.error);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  return { submit, pending, error };
}
