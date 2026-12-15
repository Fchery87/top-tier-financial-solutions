import Link from 'next/link';
import { ArrowLeft, MailCheck } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Logo } from '@/components/Logo';

export const metadata = { title: 'Accounts are invite-only', robots: { index: false } };

/**
 * Open registration is closed (ADR 0010): POST /api/auth/sign-up/email answers 403. Clients and team members get
 * an account only by redeeming the single-use invite link we send them.
 */
export default function SignUpPage() {
  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-md space-y-8 text-center">
        <div className="flex justify-center">
          <Logo size="lg" />
        </div>
        <div className="space-y-3">
          <MailCheck aria-hidden="true" className="mx-auto h-10 w-10 text-secondary" />
          <h1 className="text-2xl font-bold text-foreground">Accounts are by invitation</h1>
          <p className="text-muted-foreground">
            We create your account when you become a client. Open the invite link in the email we sent you to set
            your password. Links work once and expire after 7 days.
          </p>
          <p className="text-muted-foreground">
            No invite, or your link expired? Contact us and we will send a new one.
          </p>
        </div>
        <div className="flex flex-col gap-3">
          <Button asChild className="h-12 bg-secondary text-secondary-foreground hover:bg-secondary/90">
            <Link href="/contact">Contact us</Link>
          </Button>
          <Button asChild variant="outline" className="h-12">
            <Link href="/sign-in">I already have an account</Link>
          </Button>
        </div>
        <Link href="/" className="inline-flex items-center gap-2 text-muted-foreground hover:text-foreground transition-colors">
          <ArrowLeft aria-hidden="true" className="w-4 h-4" />
          Back to home
        </Link>
      </div>
    </div>
  );
}
