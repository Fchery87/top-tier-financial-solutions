import PortalMessages from '@/components/portal/PortalMessages';
import { PortalPageHeading } from '@/components/portal/PortalPageHeading';

export default function PortalMessagesPage() {
  return (
    <div className="container mx-auto max-w-4xl space-y-6 px-4 py-8 md:px-6">
      <PortalPageHeading title="Messages" description="Write to our team securely. We reply here and by email if you allow it." />
      <PortalMessages />
    </div>
  );
}
