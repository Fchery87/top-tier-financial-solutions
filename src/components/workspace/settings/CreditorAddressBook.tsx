'use client';

import * as React from 'react';
import { Pencil, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';
import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

type Address = {
  id: string;
  normalizedName: string;
  entityType: 'furnisher' | 'collector';
  street: string;
  city: string;
  state: string;
  zip: string;
  notes: string | null;
};

type AddressDraft = Omit<Address, 'id' | 'notes'> & { notes: string };

const empty: AddressDraft = {
  normalizedName: '',
  entityType: 'furnisher',
  street: '',
  city: '',
  state: '',
  zip: '',
  notes: '',
};

export function CreditorAddressBook() {
  const [addresses, setAddresses] = React.useState<Address[]>([]);
  const [search, setSearch] = React.useState('');
  const [draft, setDraft] = React.useState<AddressDraft>({ ...empty });
  const [editing, setEditing] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    const response = await fetch(`/api/workspace/creditor-addresses?search=${encodeURIComponent(search)}`);
    if (!response.ok) {
      toast.error('Unable to load address book');
      return;
    }
    setAddresses((await response.json()).addresses);
  }, [search]);

  React.useEffect(() => {
    void load();
  }, [load]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const response = await fetch(
      editing ? `/api/workspace/creditor-addresses/${editing}` : '/api/workspace/creditor-addresses',
      {
        method: editing ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      },
    );
    if (!response.ok) {
      if (response.status === 409) toast.error('An address for this name and type already exists. Edit that one instead.');
      else if (response.status === 400 || response.status === 422) toast.error('Enter a complete, valid address');
      else toast.error('Unable to save the address. Try again.');
      return;
    }
    toast.success(editing ? 'Address updated' : 'Address added');
    setDraft({ ...empty });
    setEditing(null);
    await load();
  }

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Configuration"
        title="Creditor & Collector Address Book"
        description="Maintain complete mailing addresses used for non-bureau dispute letters."
      />
      <form onSubmit={save} className="grid gap-3 rounded-lg border border-border p-4 md:grid-cols-2">
        <Input
          aria-label="Creditor or collector name"
          placeholder="Creditor or collector name"
          value={draft.normalizedName}
          onChange={e => setDraft({ ...draft, normalizedName: e.target.value })}
        />
        <select
          aria-label="Entity type"
          className="rounded-md border border-border bg-background px-3 py-2"
          value={draft.entityType}
          onChange={e => setDraft({ ...draft, entityType: e.target.value as Address['entityType'] })}
        >
          <option value="furnisher">Furnisher</option>
          <option value="collector">Collector</option>
        </select>
        <Input
          aria-label="Street"
          placeholder="Street"
          value={draft.street}
          onChange={e => setDraft({ ...draft, street: e.target.value })}
        />
        <Input
          aria-label="City"
          placeholder="City"
          value={draft.city}
          onChange={e => setDraft({ ...draft, city: e.target.value })}
        />
        <Input
          aria-label="State"
          placeholder="State (e.g. NY)"
          value={draft.state}
          onChange={e => setDraft({ ...draft, state: e.target.value })}
        />
        <Input
          aria-label="ZIP"
          placeholder="ZIP or ZIP+4"
          value={draft.zip}
          onChange={e => setDraft({ ...draft, zip: e.target.value })}
        />
        <Input
          aria-label="Notes"
          placeholder="Notes (optional)"
          value={draft.notes}
          onChange={e => setDraft({ ...draft, notes: e.target.value })}
        />
        <Button type="submit" variant="primary">
          <Plus className="mr-2 h-4 w-4" />
          {editing ? 'Update address' : 'Add address'}
        </Button>
      </form>
      <div className="flex gap-2">
        <Input
          aria-label="Search address book"
          placeholder="Search names"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <Search className="mt-2 h-5 w-5 text-muted-foreground" />
      </div>
      <div className="divide-y divide-border rounded-lg border border-border">
        {addresses.map(address => (
          <div key={address.id} className="flex items-center justify-between p-4">
            <div>
              <p className="font-medium capitalize">{address.normalizedName}</p>
              <p className="text-sm text-muted-foreground">
                {address.street}, {address.city}, {address.state} {address.zip} · {address.entityType}
              </p>
            </div>
            <Button
              variant="ghost"
              onClick={() => {
                setEditing(address.id);
                setDraft({
                  normalizedName: address.normalizedName,
                  entityType: address.entityType,
                  street: address.street,
                  city: address.city,
                  state: address.state,
                  zip: address.zip,
                  notes: address.notes || '',
                });
              }}
            >
              <Pencil className="mr-2 h-4 w-4" />
              Edit
            </Button>
          </div>
        ))}
      </div>
    </div>
  );
}
