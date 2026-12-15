import PortalNotificationPreferences from '@/components/portal/PortalNotificationPreferences';
import PortalFeedback from '@/components/portal/PortalFeedback';
import PortalTwoFactorCard from '@/components/portal/PortalTwoFactorCard';
import { PortalPageHeading } from '@/components/portal/PortalPageHeading';

export default function PortalPreferencesPage() {
  return (
    <div className="container mx-auto max-w-2xl space-y-6 px-4 py-8 md:px-6">
      <PortalPageHeading title="Preferences" description="Choose how we contact you and keep your account secure." />
      <PortalNotificationPreferences />
      <PortalTwoFactorCard />
      <PortalFeedback />
    </div>
  );
}
