'use client';

import * as React from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  Mail,
  Phone,
  Eye,
  Archive,
  ArchiveRestore,
  RefreshCw,
  Plus,
  UserPlus,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/Button';
import { DataTable } from '@/components/workspace/DataTable';
import { StatusBadge, getStatusVariant } from '@/components/workspace/StatusBadge';
import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { StatGrid, type StatItem } from '@/components/workspace/StatGrid';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { formatDate } from '@/lib/format';
import { getSafeFullName, getSafeInitials } from '@/lib/client-utils';
import { CreateClientModal } from '@/components/workspace/clients/CreateClientModal';
import { EditClientModal } from '@/components/workspace/clients/EditClientModal';
import { ClientFilters } from '@/components/workspace/clients/ClientFilters';

interface Client {
  id: string;
  user_id: string | null;
  lead_id: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  status: string;
  notes: string | null;
  converted_at: string;
  created_at: string;
  updated_at: string;
  user_name: string | null;
  archived_at: string | null;
}

const statusOptions = [
  { value: 'all', label: 'All Clients' },
  { value: 'active', label: 'Active' },
  { value: 'pending', label: 'Pending' },
  { value: 'paused', label: 'Paused' },
  { value: 'completed', label: 'Completed' },
  { value: 'cancelled', label: 'Cancelled' },
];

export default function ClientsPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [clients, setClients] = React.useState<Client[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [selectedStatus, setSelectedStatus] = React.useState<string>(() => {
    const fromUrl = searchParams.get('status');
    const allowed = statusOptions.map((option) => option.value);
    return fromUrl && allowed.includes(fromUrl) ? fromUrl : 'all';
  });
  const [searchQuery, setSearchQuery] = React.useState('');
  const [showAddModal, setShowAddModal] = React.useState(false);
  const [showConvertModal, setShowConvertModal] = React.useState(false);
  const [pendingArchiveId, setPendingArchiveId] = React.useState<string | null>(null);
  const [includeArchived, setIncludeArchived] = React.useState(false);
  const [searchTruncated, setSearchTruncated] = React.useState(false);

  const fetchClients = React.useCallback(async () => {
    setLoading(true);
    try {
      const statusParam = selectedStatus !== 'all' ? `&status=${selectedStatus}` : '';
      const searchParam = searchQuery.trim() ? `&search=${encodeURIComponent(searchQuery.trim())}` : '';
      const archivedParam = includeArchived ? '&include_archived=true' : '';
      const response = await fetch(`/api/workspace/clients?page=1&limit=100${statusParam}${searchParam}${archivedParam}`);
      if (!response.ok) {
        toast.error('Failed to load clients');
        return;
      }
      const data = await response.json();
      setClients(data.items);
      setSearchTruncated(Boolean(data.search_truncated));
    } catch {
      toast.error('Failed to load clients');
    } finally {
      setLoading(false);
    }
  }, [selectedStatus, searchQuery, includeArchived]);

  React.useEffect(() => {
    // Debounce typing: every search decrypts on the server.
    const timer = setTimeout(() => { void fetchClients(); }, 250);
    return () => clearTimeout(timer);
  }, [fetchClients]);

  const setArchived = async (id: string, archived: boolean) => {
    try {
      const response = await fetch(`/api/workspace/clients/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ archived }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        toast.error(body.error || (archived ? 'Failed to archive the client' : 'Failed to restore the client'));
        return;
      }
      toast.success(archived ? 'Client archived' : 'Client restored');
      void fetchClients();
    } catch {
      toast.error(archived ? 'Failed to archive the client' : 'Failed to restore the client');
    }
  };

  const confirmArchive = async () => {
    if (!pendingArchiveId) return;
    const id = pendingArchiveId;
    setPendingArchiveId(null);
    await setArchived(id, true);
  };

  const columns = [
    {
      key: 'name',
      header: 'Client',
      render: (item: Client) => {
        const initials = getSafeInitials(item.first_name, item.last_name);
        const fullName = getSafeFullName(item.first_name, item.last_name);

        return (
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-muted font-mono text-xs font-semibold text-foreground">
              {initials}
            </div>
            <div>
              <p className="flex items-center gap-2 font-medium">
                {fullName}
                {item.archived_at && <StatusBadge status="Archived" variant="default" />}
              </p>
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <Mail className="h-3 w-3" />
                {item.email || '—'}
              </p>
            </div>
          </div>
        );
      },
    },
    {
      key: 'phone',
      header: 'Phone',
      render: (item: Client) => (
        <span className="text-sm text-muted-foreground flex items-center gap-1">
          <Phone className="w-3 h-3" />
          {item.phone || '—'}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      render: (item: Client) => (
        <StatusBadge
          status={item.status}
          variant={getStatusVariant(item.status)}
        />
      ),
    },
    {
      key: 'converted_at',
      header: 'Client Since',
      render: (item: Client) => (
        <span className="text-sm text-muted-foreground">
          {formatDate(item.converted_at)}
        </span>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      render: (item: Client) => (
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8"
            aria-label="Open client"
            onClick={(e) => {
              e.stopPropagation();
              router.push(`/workspace/clients/${item.id}`);
            }}
          >
            <Eye className="w-4 h-4" />
          </Button>
          {item.archived_at ? (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8"
              aria-label="Restore client"
              onClick={(e) => {
                e.stopPropagation();
                void setArchived(item.id, false);
              }}
            >
              <ArchiveRestore className="w-4 h-4" />
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 text-destructive hover:text-destructive"
              aria-label="Archive client"
              onClick={(e) => {
                e.stopPropagation();
                setPendingArchiveId(item.id);
              }}
            >
              <Archive className="w-4 h-4" />
            </Button>
          )}
        </div>
      ),
    },
  ];

  const activeCount = clients.filter(c => c.status === 'active').length;
  const pendingCount = clients.filter(c => c.status === 'pending').length;
  const completedCount = clients.filter(c => c.status === 'completed').length;

  const stats: StatItem[] = [
    { label: 'Total Clients', value: clients.length },
    { label: 'Active', value: activeCount, tone: 'up', href: '/workspace/clients?status=active' },
    { label: 'Pending', value: pendingCount, tone: 'warning', href: '/workspace/clients?status=pending' },
    { label: 'Completed', value: completedCount, tone: 'brass', href: '/workspace/clients?status=completed' },
  ];

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Case Management"
        title="Clients"
        description="Manage clients, agreements, and credit analysis."
        actions={
          <>
            <Button variant="outline" onClick={fetchClients} disabled={loading}>
              <RefreshCw className={`mr-2 h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </Button>
            <Button variant="outline" onClick={() => setShowConvertModal(true)}>
              <UserPlus className="mr-2 h-4 w-4" />
              Convert Lead
            </Button>
            <Button onClick={() => setShowAddModal(true)}>
              <Plus className="mr-2 h-4 w-4" />
              Add Client
            </Button>
          </>
        }
      />

      <StatGrid items={stats} columns={4} />

      <ClientFilters
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        selectedStatus={selectedStatus}
        onStatusChange={setSelectedStatus}
        options={statusOptions}
        includeArchived={includeArchived}
        onIncludeArchivedChange={setIncludeArchived}
      />

      {searchTruncated && (
        <p role="status" className="text-xs text-muted-foreground">
          Search covered the newest clients only. Narrow the list with a status filter, or turn the Include archived toggle off, to reach older clients.
        </p>
      )}

      <DataTable
        columns={columns}
        data={clients}
        loading={loading}
        onRowClick={(item) => router.push(`/workspace/clients/${item.id}`)}
        emptyMessage="No clients found. Add a new client or convert a lead to get started."
      />

      <CreateClientModal
        open={showAddModal}
        onClose={() => setShowAddModal(false)}
        onClientCreated={fetchClients}
      />

      <EditClientModal
        open={showConvertModal}
        onClose={() => setShowConvertModal(false)}
        onConverted={fetchClients}
      />

      <ConfirmDialog
        open={pendingArchiveId !== null}
        onOpenChange={(open) => { if (!open) setPendingArchiveId(null); }}
        title="Archive Client"
        description="The client is hidden from lists. Nothing is deleted: signed agreements, disclosures, invoices and billing records are kept, and the client can be restored."
        confirmLabel="Archive"
        onConfirm={confirmArchive}
        variant="danger"
      />
    </div>
  );
}
