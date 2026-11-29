import { loadClientNotes } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toNotes } from '@/lib/client-workspace/view-models';
import { NotesTab } from '@/components/workspace/client-detail/NotesTab';

export default async function NotesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const notes = await loadForTab(() => loadClientNotes(id));
  return <NotesTab clientId={id} notes={toNotes(notes)} />;
}
