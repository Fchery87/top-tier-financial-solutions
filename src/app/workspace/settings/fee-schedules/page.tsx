import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { FeeScheduleEditor } from '@/components/admin/FeeScheduleEditor';

export default function FeeSchedulesPage() {
  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Billing"
        title="Fee Schedules"
        description="Per-bureau deletion prices and the Credit Audit fee new client fee terms are copied from."
      />
      <FeeScheduleEditor />
    </div>
  );
}
