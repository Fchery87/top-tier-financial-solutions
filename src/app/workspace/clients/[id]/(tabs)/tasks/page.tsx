import { loadClientTasks } from '@/lib/client-workspace/loaders';
import { loadForTab } from '@/lib/client-workspace/tab-access';
import { toTasks } from '@/lib/client-workspace/view-models';
import { TasksTab } from '@/components/workspace/client-detail/TasksTab';

export default async function TasksPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const tasks = await loadForTab(() => loadClientTasks(id));
  return <TasksTab clientId={id} tasks={toTasks(tasks)} />;
}
