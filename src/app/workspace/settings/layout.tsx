import { redirect } from 'next/navigation';
import { requireCapability } from '@/lib/admin-session';
import { SettingsNav } from '@/components/workspace/settings/SettingsNav';

/**
 * Configuration area. The parent /workspace layout already enforces sign-in,
 * team role and MFA; this layout adds the settings:write gate that /admin used
 * to apply, so staff (settings:read only) are sent back to the workspace.
 */
export default async function SettingsLayout({ children }: { children: React.ReactNode }) {
  const user = await requireCapability('settings:write');
  if (!user) redirect('/workspace');

  return (
    <div className="space-y-6">
      <SettingsNav />
      {children}
    </div>
  );
}
