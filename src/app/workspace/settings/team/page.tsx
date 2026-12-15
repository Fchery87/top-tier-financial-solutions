import { redirect } from 'next/navigation';

import { TeamManager } from '@/components/workspace/team/TeamManager';
import { TeamInvitePanel } from '@/components/workspace/team/TeamInvitePanel';
import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { isMfaEnrollmentTheDenial, requireCapability } from '@/lib/admin-session';
import { MFA_ENROLLMENT_PATH } from '@/lib/mfa';

export default async function TeamPage() {
  const adminUser = await requireCapability('team:manage');
  if (!adminUser) {
    // Team management needs TOTP in production: send an unenrolled manager to enroll instead of a dead end.
    if (await isMfaEnrollmentTheDenial('team:manage')) {
      redirect(MFA_ENROLLMENT_PATH);
    }
    redirect('/workspace/settings');
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Settings"
        title="Team & Roles"
        description="Manage workspace access and review recent administrative changes."
      />
      <TeamInvitePanel />
      <TeamManager currentUserId={adminUser.id} />
    </div>
  );
}
