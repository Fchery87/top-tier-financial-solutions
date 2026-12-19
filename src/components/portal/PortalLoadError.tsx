import { AlertTriangle } from 'lucide-react';
import { EmptyState } from '@/components/ui/EmptyState';

/** Shown when a server-rendered portal page cannot load. Generic on purpose: no error detail reaches the client. */
export function PortalLoadError() {
  return (
    <div className="container mx-auto px-4 py-8 md:px-6">
      <EmptyState
        icon={AlertTriangle}
        title="We could not load this page"
        description="Please refresh in a moment. If it keeps happening, contact our team."
      />
    </div>
  );
}
