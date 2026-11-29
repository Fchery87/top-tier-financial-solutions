import { redirect } from 'next/navigation';

const LEGACY_TABS = new Set(['overview', 'progress', 'reports', 'disputes', 'tasks', 'notes', 'billing']);

/** Old `?tab=` links keep working by redirecting to the matching tab route. Progress lives on the Overview until the Scores tab exists (Task 13). */
export default async function ClientIndex({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { id } = await params;
  const { tab } = await searchParams;
  const slug = tab && LEGACY_TABS.has(tab) ? (tab === 'progress' ? 'overview' : tab) : 'overview';
  redirect(`/workspace/clients/${id}/${slug}`);
}
