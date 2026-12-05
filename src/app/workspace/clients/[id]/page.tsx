import { redirect } from 'next/navigation';

/** Old `?tab=` values and the tab route each now lives at. Progress moved to the Scores tab. */
const TAB_ROUTES: Readonly<Record<string, string>> = {
  overview: 'overview',
  progress: 'scores',
  scores: 'scores',
  documents: 'documents',
  messages: 'messages',
  tasks: 'tasks',
  notes: 'notes',
  billing: 'billing',
  reports: 'reports',
  disputes: 'disputes',
};

/**
 * `/workspace/clients/{id}` redirects to a tab, and old `?tab=` links keep working. This page sits outside the
 * `(tabs)` group on purpose: inside it, the tabs layout (client load and sensitive-read audit) would also render
 * for the redirecting request, writing a second audit row on every hard load.
 */
export default async function ClientIndex({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { id } = await params;
  const { tab } = await searchParams;
  const slug = (tab && Object.hasOwn(TAB_ROUTES, tab) ? TAB_ROUTES[tab] : undefined) ?? 'overview';
  redirect(`/workspace/clients/${encodeURIComponent(id)}/${slug}`);
}
