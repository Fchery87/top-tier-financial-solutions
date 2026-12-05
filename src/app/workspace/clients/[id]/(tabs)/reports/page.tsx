import { redirect } from 'next/navigation';
import { loadClientCore, loadClientCreditData } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toCreditAccounts, toCreditReports } from '@/lib/client-workspace/view-models';
import { ReportsTab } from '@/components/workspace/client-detail/ReportsTab';

export default async function ReportsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [core, credit] = await loadForTab(() => Promise.all([loadClientCore(id), loadClientCreditData(id)]));
  if (!core) redirect('/workspace/clients');
  return (
    <ReportsTab clientId={id} creditReports={toCreditReports(core.credit_reports)}
      creditAccounts={toCreditAccounts(credit.credit_accounts)} />
  );
}
