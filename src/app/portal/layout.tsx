import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { getUserRole } from '@/lib/admin-auth';
import { isTeamRole } from '@/lib/capabilities';
import PortalHeader from '@/components/portal/PortalHeader';
import PortalNav from '@/components/portal/PortalNav';
import { getTwoFactorEnabled } from '@/lib/mfa-status';
import { shouldAdviseMfa } from '@/lib/mfa';
import { MfaAdviceBanner } from '@/components/security/MfaAdviceBanner';
import { isUserBanned } from '@/lib/user-ban';
import { ACCOUNT_SUSPENDED_PATH } from '@/lib/ban-policy';
import { isPortalAccountClosed } from '@/lib/portal-account';
import { loadPortalGreetingName } from '@/lib/portal/greeting';
import { PortalAccountClosed } from '@/components/portal/PortalAccountClosed';

export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) redirect('/sign-in?next=/portal');
  // Read the ban from the database: the cached session cookie outlives a ban by up to 5 minutes.
  if (await isUserBanned(session.user.id)) redirect(ACCOUNT_SUSPENDED_PATH);
  const role = await getUserRole(session.user.email);
  if (isTeamRole(role)) redirect('/workspace');

  // An archived client file is a closed account: show a plain notice, not the portal.
  if (await isPortalAccountClosed(session.user.id)) return <PortalAccountClosed />;

  // Optional but strongly advised. Read from the database: the session cache can lag.
  const twoFactorEnabled = await getTwoFactorEnabled(session.user.id);

  const firstName = await loadPortalGreetingName(session.user.id);
  return (
    <div className="portal-shell min-h-screen">
      <PortalHeader userName={firstName} />
      <PortalNav />
      {shouldAdviseMfa(twoFactorEnabled) && <MfaAdviceBanner audience="client" />}
      {children}
    </div>
  );
}
