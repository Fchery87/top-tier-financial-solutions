'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Loader2, Lock, User } from 'lucide-react';
import { signIn } from '@/lib/auth-client';
import { resolvePostSignInLanding } from '@/lib/post-sign-in-landing';
import { Button } from '@/components/ui/Button';
import { Logo } from '@/components/Logo';

const MIN_PASSWORD = 12;
const INPUT_CLASS = 'w-full h-12 pl-11 pr-4 bg-card border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-secondary focus:border-transparent transition-all text-foreground placeholder:text-muted-foreground';

const COPY = {
  portal: {
    title: 'Set up your client portal',
    subtitle: 'Choose a password to finish creating your account.',
    endpoint: '/api/portal/invite/accept',
  },
  team: {
    title: 'Join the team workspace',
    subtitle: 'Enter your name and choose a password to create your account.',
    endpoint: '/api/public/team-invite/accept',
  },
} as const;

/**
 * Redeems an invite link. The token arrives in the URL fragment (never sent to the server in the page request),
 * is read once and removed from the address bar, then posted with the chosen password.
 */
export function InviteAcceptForm({ kind }: { kind: 'portal' | 'team' }) {
  const router = useRouter();
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  // The fragment is cleared from the address bar on first read, so keep it: React replays effects in development
  // (StrictMode) and the replay would otherwise see an empty fragment and drop the token.
  const fragmentRef = useRef<string | null | undefined>(undefined);
  const copy = COPY[kind];

  useEffect(() => {
    // Reading the fragment after mount is the only way to see it; it is read once per page load.
    if (fragmentRef.current === undefined) {
      const fragment = window.location.hash.replace(/^#/, '');
      fragmentRef.current = fragment || null;
      if (fragment) window.history.replaceState(null, '', window.location.pathname);
    }
    setToken(fragmentRef.current);
  }, []);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (password !== confirm) return setError('Passwords do not match.');
    if (password.length < MIN_PASSWORD) return setError(`Use at least ${MIN_PASSWORD} characters.`);
    if (kind === 'team' && !name.trim()) return setError('Enter your name.');
    setBusy(true);
    let accepted = false;
    try {
      const body = kind === 'team' ? { token, name: name.trim(), password } : { token, password };
      const response = await fetch(copy.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(typeof data.error === 'string' ? data.error : 'Could not accept the invite. Try again.');
        return;
      }
      // The invite is consumed from here on: a later failure must never ask the user to redeem it again.
      accepted = true;
      const signedIn = await signIn.email({ email: data.email, password });
      if (signedIn.error) {
        setCreated(true);
        return;
      }
      router.push(await resolvePostSignInLanding(null));
      router.refresh();
    } catch {
      if (accepted) setCreated(true);
      else setError('Something went wrong. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main id="main-content" tabIndex={-1} className="min-h-screen bg-background flex items-center justify-center p-4 outline-none">
      <div className="w-full max-w-md space-y-8">
        <div className="text-center">
          <div className="flex justify-center mb-6">
            <Logo size="lg" />
          </div>
          <h1 className="text-2xl font-bold text-foreground">{copy.title}</h1>
          <p className="text-muted-foreground mt-2">{copy.subtitle}</p>
        </div>

        {created ? (
          <div role="status" className="bg-card border border-border text-foreground px-4 py-3 rounded-lg text-sm space-y-2">
            <p className="font-medium">Your account was created.</p>
            <p>Sign in with your email and the password you just chose to continue.</p>
            <Link href="/sign-in" className="inline-block text-secondary hover:underline font-medium">Sign in</Link>
          </div>
        ) : token === null ? (
          <div role="alert" className="bg-destructive/10 border border-destructive/20 text-destructive px-4 py-3 rounded-lg text-sm">
            This invite link is incomplete. Open the full link from your invitation email, or contact us for a new one.
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-6" noValidate>
            {error && (
              <div role="alert" className="bg-destructive/10 border border-destructive/20 text-destructive px-4 py-3 rounded-lg text-sm">
                {error}
              </div>
            )}
            <div className="space-y-4">
              {kind === 'team' && (
                <div>
                  <label htmlFor="invite-name" className="block text-sm font-medium text-foreground mb-2">Full name</label>
                  <div className="relative flex items-center">
                    <span className="absolute left-3 flex items-center pointer-events-none"><User aria-hidden="true" className="w-5 h-5 text-muted-foreground" /></span>
                    <input id="invite-name" type="text" autoComplete="name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} className={INPUT_CLASS} />
                  </div>
                </div>
              )}
              <div>
                <label htmlFor="invite-password" className="block text-sm font-medium text-foreground mb-2">Password</label>
                <div className="relative flex items-center">
                  <span className="absolute left-3 flex items-center pointer-events-none"><Lock aria-hidden="true" className="w-5 h-5 text-muted-foreground" /></span>
                  <input id="invite-password" type="password" autoComplete="new-password" required minLength={MIN_PASSWORD} maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} aria-describedby="invite-password-hint" className={INPUT_CLASS} />
                </div>
                <p id="invite-password-hint" className="mt-1 text-xs text-muted-foreground">At least {MIN_PASSWORD} characters.</p>
              </div>
              <div>
                <label htmlFor="invite-confirm" className="block text-sm font-medium text-foreground mb-2">Confirm password</label>
                <div className="relative flex items-center">
                  <span className="absolute left-3 flex items-center pointer-events-none"><Lock aria-hidden="true" className="w-5 h-5 text-muted-foreground" /></span>
                  <input id="invite-confirm" type="password" autoComplete="new-password" required maxLength={128} value={confirm} onChange={(e) => setConfirm(e.target.value)} className={INPUT_CLASS} />
                </div>
              </div>
            </div>
            <Button type="submit" disabled={busy || token === undefined} className="w-full h-12 bg-secondary text-secondary-foreground hover:bg-secondary/90">
              {busy ? (<><Loader2 aria-hidden="true" className="w-5 h-5 animate-spin mr-2" />Creating account...</>) : 'Create account'}
            </Button>
          </form>
        )}

        <p className="text-center text-muted-foreground">
          Already set up?{' '}
          <Link href="/sign-in" className="text-secondary hover:underline font-medium">Sign in</Link>
        </p>
      </div>
    </main>
  );
}
