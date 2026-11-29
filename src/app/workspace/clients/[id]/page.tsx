import { redirect } from 'next/navigation';

const LEGACY_TABS = new Set(['overview', 'progress', 'reports', 'disputes', 'tasks', 'notes', 'billing']);

/** Old `?tab=` links keep working by redirecting to the matching tab route. */
export default async function ClientIndex({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { id } = await params;
  const { tab } = await searchParams;
  const slug = tab && LEGACY_TABS.has(tab) ? (tab === 'progress' ? 'scores' : tab) : 'overview';
  redirect(`/workspace/clients/${id}/${slug}`);
}
