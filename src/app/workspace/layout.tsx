import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { auth } from '@/lib/auth';
import { getUserRole } from '@/lib/admin-auth';
import { getTwoFactorEnabled } from '@/lib/mfa-status';
import { decideMfaRequirement, MFA_ENROLLMENT_PATH, shouldAdviseMfa } from '@/lib/mfa';
import { MfaAdviceBanner } from '@/components/security/MfaAdviceBanner';
import { isTeamRole } from '@/lib/capabilities';
import { WorkspaceShell } from '@/components/workspace/WorkspaceShell';
import { isUserBanned } from '@/lib/user-ban';
import { ACCOUNT_SUSPENDED_PATH } from '@/lib/ban-policy';

export default async function WorkspaceLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user?.email) redirect('/sign-in?next=/workspace');

  // Read the ban from the database: the cached session cookie outlives a ban by up to 5 minutes.
  if (await isUserBanned(session.user.id)) redirect(ACCOUNT_SUSPENDED_PATH);

  // Re-query the role from the database rather than trust session.user.role:
  // the session's cookieCache (see auth.ts) can serve a role for up to 5
  // minutes without hitting the DB, which would let a role that was just
  // revoked (demotion/ban) stay effective past that window if trusted here.
  const role = await getUserRole(session.user.email);
  if (!isTeamRole(role)) redirect('/portal');

  // MFA is optional unless MFA_REQUIRED_FOR_TEAM is set (see src/lib/mfa.ts), but
  // unenrolled users always get a banner advising it. Read the flag from the database for the
  // same reason as the role. The enrollment page lives outside this layout.
  const twoFactorEnabled = await getTwoFactorEnabled(session.user.id);
  if (decideMfaRequirement({ role, twoFactorEnabled }) === 'enrollment_required') {
    redirect(MFA_ENROLLMENT_PATH);
  }

  return (
    <WorkspaceShell role={role} userId={session.user.id} userEmail={session.user.email}>
      {shouldAdviseMfa(twoFactorEnabled) && <MfaAdviceBanner audience="team" />}
      {children}
    </WorkspaceShell>
  );
}
