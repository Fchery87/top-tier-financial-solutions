'use client';

import * as React from 'react';
import { motion } from 'framer-motion';
import { X, Upload, Loader2, FileImage } from 'lucide-react';
import Image from 'next/image';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { toast } from 'sonner';

const US_STATES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
  'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
];

const DOCUMENT_TYPES = [
  { value: 'government_id', label: 'Government ID (License/Passport)' },
  { value: 'ssn_card', label: 'Social Security Card' },
  { value: 'proof_of_address', label: 'Proof of Address (Utility Bill)' },
  { value: 'other', label: 'Other Document' },
];

export const ENGAGEMENT_OPTIONS = [
  { value: 'credit_restoration', label: 'Credit Restoration' },
  { value: 'credit_audit', label: 'Credit Audit' },
  { value: '', label: 'None for now' },
] as const;

type ServiceTypeChoice = (typeof ENGAGEMENT_OPTIONS)[number]['value'];

const EMPTY_FORM = {
  first_name: '',
  last_name: '',
  email: '',
  phone: '',
  street_address: '',
  city: '',
  state: '',
  zip_code: '',
  date_of_birth: '',
  ssn_last_4: '',
  notes: '',
};

type ClientForm = typeof EMPTY_FORM;

/** The POST body: trimmed values, every blank optional field (a cleared DOB input is '') sent as null. */
export function toCreateClientPayload(form: ClientForm, serviceType: ServiceTypeChoice) {
  const blankToNull = (value: string) => (value.trim() === '' ? null : value.trim());
  return {
    first_name: form.first_name.trim(),
    last_name: form.last_name.trim(),
    email: form.email.trim(),
    phone: blankToNull(form.phone),
    street_address: blankToNull(form.street_address),
    city: blankToNull(form.city),
    state: blankToNull(form.state),
    zip_code: blankToNull(form.zip_code),
    date_of_birth: blankToNull(form.date_of_birth),
    ssn_last_4: blankToNull(form.ssn_last_4),
    notes: blankToNull(form.notes),
    ...(serviceType ? { service_type: serviceType } : {}),
  };
}

async function readError(response: Response, fallback: string): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  return typeof body?.error === 'string' && body.error ? body.error : fallback;
}

interface CreateClientModalProps {
  open: boolean;
  onClose: () => void;
  onClientCreated: () => void;
}

export function CreateClientModal({ open, onClose, onClientCreated }: CreateClientModalProps) {
  const [newClient, setNewClient] = React.useState<ClientForm>(EMPTY_FORM);
  const [serviceType, setServiceType] = React.useState<ServiceTypeChoice>('credit_restoration');
  const [pendingDocuments, setPendingDocuments] = React.useState<Array<{
    file: File;
    type: string;
    preview?: string;
  }>>([]);
  const [saving, setSaving] = React.useState(false);
  // Set once the client exists, so a retry after a failed document upload never creates it twice.
  const [createdClientId, setCreatedClientId] = React.useState<string | null>(null);
  const locked = createdClientId !== null;
  const fieldId = React.useId();

  const resetForm = () => {
    setNewClient(EMPTY_FORM);
    setServiceType('credit_restoration');
    setPendingDocuments([]);
    setCreatedClientId(null);
  };

  const dismiss = () => {
    onClose();
    setPendingDocuments([]);
    setCreatedClientId(null);
  };

  const uploadDocuments = async (clientId: string) => {
    const failed: typeof pendingDocuments = [];
    for (const doc of pendingDocuments) {
      const formData = new FormData();
      formData.append('file', doc.file);
      formData.append('document_type', doc.type);
      try {
        const upload = await fetch(`/api/workspace/clients/${encodeURIComponent(clientId)}/documents`, {
          method: 'POST',
          body: formData,
        });
        if (!upload.ok) failed.push(doc);
      } catch {
        failed.push(doc);
      }
    }
    return failed;
  };

  const handleAddClient = async () => {
    if (!createdClientId) {
      if (!newClient.first_name.trim() || !newClient.last_name.trim() || !newClient.email.trim()) {
        toast.error('Please fill in required fields');
        return;
      }

      if (newClient.ssn_last_4 && !/^\d{4}$/.test(newClient.ssn_last_4)) {
        toast.error('SSN last 4 must be exactly 4 digits');
        return;
      }
    }

    setSaving(true);
    try {
      let clientId = createdClientId;
      if (!clientId) {
        const response = await fetch('/api/workspace/clients', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(toCreateClientPayload(newClient, serviceType)),
        });
        if (!response.ok) {
          toast.error(await readError(response, 'Failed to create the client'));
          return;
        }
        const clientData = await response.json();
        clientId = clientData.id as string;
        setCreatedClientId(clientId);
        onClientCreated();
      }

      const failed = await uploadDocuments(clientId);
      if (failed.length > 0) {
        setPendingDocuments(failed);
        toast.error(`The client was created, but ${failed.length} ${failed.length === 1 ? 'document' : 'documents'} failed to upload. Try again.`);
        return;
      }

      onClose();
      resetForm();
    } catch {
      toast.error('Failed to create the client');
    } finally {
      setSaving(false);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>, docType: string) => {
    const files = e.target.files;
    if (!files) return;

    const newDocs = Array.from(files).map(file => ({
      file,
      type: docType,
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
    }));

    setPendingDocuments(prev => [...prev, ...newDocs]);
    e.target.value = '';
  };

  const removeDocument = (index: number) => {
    setPendingDocuments(prev => {
      const doc = prev[index];
      if (doc.preview) URL.revokeObjectURL(doc.preview);
      return prev.filter((_, i) => i !== index);
    });
  };

  if (!open) return null;

  const id = (name: string) => `${fieldId}-${name}`;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm overflow-y-auto"
      onClick={dismiss}
    >
      <motion.div
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.95, opacity: 0 }}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl my-8"
      >
        <Card className="bg-card border-border shadow-2xl max-h-[90vh] overflow-y-auto">
          <CardHeader>
            <CardTitle>Add New Client</CardTitle>
            <CardDescription>Enter client information to create a new record.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {locked && (
              <p role="status" className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning">
                The client was created. Only the documents below can still be changed; edit other details from the client&apos;s Overview.
              </p>
            )}
            <fieldset disabled={locked} className="space-y-6 disabled:opacity-70">
              <div>
                <h3 className="text-sm font-semibold text-muted-foreground mb-3">Basic Information</h3>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor={id('first')} className="text-sm font-medium">First Name *</label>
                    <Input
                      id={id('first')}
                      value={newClient.first_name}
                      onChange={(e) => setNewClient({ ...newClient, first_name: e.target.value })}
                      placeholder="John"
                    />
                  </div>
                  <div>
                    <label htmlFor={id('last')} className="text-sm font-medium">Last Name *</label>
                    <Input
                      id={id('last')}
                      value={newClient.last_name}
                      onChange={(e) => setNewClient({ ...newClient, last_name: e.target.value })}
                      placeholder="Doe"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-4 mt-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor={id('email')} className="text-sm font-medium">Email *</label>
                    <Input
                      id={id('email')}
                      type="email"
                      value={newClient.email}
                      onChange={(e) => setNewClient({ ...newClient, email: e.target.value })}
                      placeholder="john@example.com"
                    />
                  </div>
                  <div>
                    <label htmlFor={id('phone')} className="text-sm font-medium">Phone</label>
                    <Input
                      id={id('phone')}
                      value={newClient.phone}
                      onChange={(e) => setNewClient({ ...newClient, phone: e.target.value })}
                      placeholder="(555) 123-4567"
                    />
                  </div>
                </div>
                <div className="mt-4">
                  <label htmlFor={id('engagement')} className="text-sm font-medium">Initial engagement</label>
                  <select
                    id={id('engagement')}
                    value={serviceType}
                    onChange={(e) => setServiceType(e.target.value as ServiceTypeChoice)}
                    className="w-full h-10 px-3 py-2 text-sm rounded-md border border-input bg-background"
                  >
                    {ENGAGEMENT_OPTIONS.map((option) => (
                      <option key={option.value || 'none'} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                  <p className="text-xs text-muted-foreground mt-1">Opened at the Lead stage together with the client record.</p>
                </div>
              </div>

              <div>
                <h3 className="text-sm font-semibold text-muted-foreground mb-3">Address</h3>
                <div className="space-y-4">
                  <div>
                    <label htmlFor={id('street')} className="text-sm font-medium">Street Address</label>
                    <Input
                      id={id('street')}
                      value={newClient.street_address}
                      onChange={(e) => setNewClient({ ...newClient, street_address: e.target.value })}
                      placeholder="123 Main St, Apt 4B"
                    />
                  </div>
                  <div className="grid grid-cols-6 gap-4">
                    <div className="col-span-6 sm:col-span-3">
                      <label htmlFor={id('city')} className="text-sm font-medium">City</label>
                      <Input
                        id={id('city')}
                        value={newClient.city}
                        onChange={(e) => setNewClient({ ...newClient, city: e.target.value })}
                        placeholder="New York"
                      />
                    </div>
                    <div className="col-span-2 sm:col-span-1">
                      <label htmlFor={id('state')} className="text-sm font-medium">State</label>
                      <select
                        id={id('state')}
                        value={newClient.state}
                        onChange={(e) => setNewClient({ ...newClient, state: e.target.value })}
                        className="w-full h-10 px-3 py-2 text-sm rounded-md border border-input bg-background"
                      >
                        <option value="">--</option>
                        {US_STATES.map((state) => (
                          <option key={state} value={state}>{state}</option>
                        ))}
                      </select>
                    </div>
                    <div className="col-span-4 sm:col-span-2">
                      <label htmlFor={id('zip')} className="text-sm font-medium">ZIP Code</label>
                      <Input
                        id={id('zip')}
                        value={newClient.zip_code}
                        onChange={(e) => setNewClient({ ...newClient, zip_code: e.target.value })}
                        placeholder="10001"
                        maxLength={10}
                      />
                    </div>
                  </div>
                </div>
              </div>

              <div>
                <h3 className="text-sm font-semibold text-muted-foreground mb-3">Personal Identification</h3>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor={id('dob')} className="text-sm font-medium">Date of Birth</label>
                    <Input
                      id={id('dob')}
                      type="date"
                      value={newClient.date_of_birth}
                      onChange={(e) => setNewClient({ ...newClient, date_of_birth: e.target.value })}
                    />
                  </div>
                  <div>
                    <label htmlFor={id('ssn')} className="text-sm font-medium">SSN (Last 4 digits)</label>
                    <Input
                      id={id('ssn')}
                      value={newClient.ssn_last_4}
                      onChange={(e) => {
                        const val = e.target.value.replace(/\D/g, '').slice(0, 4);
                        setNewClient({ ...newClient, ssn_last_4: val });
                      }}
                      placeholder="1234"
                      maxLength={4}
                      inputMode="numeric"
                    />
                    <p className="text-xs text-muted-foreground mt-1">For verification purposes only</p>
                  </div>
                </div>
              </div>
            </fieldset>

            <div>
              <h3 className="text-sm font-semibold text-muted-foreground mb-3">Identity Documents</h3>
              <p className="text-xs text-muted-foreground mb-4">
                Upload copies of ID, SSN card, and proof of address (required for credit dispute letters)
              </p>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {DOCUMENT_TYPES.map((docType) => (
                  <label
                    key={docType.value}
                    className="flex items-center gap-3 p-3 border border-dashed border-border rounded-lg cursor-pointer hover:border-secondary/50 transition-colors"
                  >
                    <Upload className="w-5 h-5 text-muted-foreground" />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate">{docType.label}</p>
                      <p className="text-xs text-muted-foreground">Click to upload</p>
                    </div>
                    <input
                      type="file"
                      accept="image/*,.pdf"
                      className="hidden"
                      onChange={(e) => handleFileSelect(e, docType.value)}
                    />
                  </label>
                ))}
              </div>

              {pendingDocuments.length > 0 && (
                <div className="mt-4 space-y-2">
                  <p className="text-sm font-medium">Pending uploads ({pendingDocuments.length})</p>
                  {pendingDocuments.map((doc, index) => (
                    <div
                      key={index}
                      className="flex items-center gap-3 p-2 bg-muted/50 rounded-lg"
                    >
                      {doc.preview ? (
                        <Image
                          src={doc.preview}
                          alt=""
                          width={40}
                          height={40}
                          unoptimized
                          className="w-10 h-10 object-cover rounded"
                        />
                      ) : (
                        <FileImage className="w-10 h-10 p-2 text-muted-foreground" />
                      )}
                      <div className="flex-1 min-w-0">
                        <p className="text-sm truncate">{doc.file.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {DOCUMENT_TYPES.find(t => t.value === doc.type)?.label}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-8 w-8"
                        aria-label={`Remove ${doc.file.name}`}
                        onClick={() => removeDocument(index)}
                      >
                        <X className="w-4 h-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <label htmlFor={id('notes')} className="text-sm font-medium">Notes</label>
              <textarea
                id={id('notes')}
                value={newClient.notes}
                disabled={locked}
                onChange={(e) => setNewClient({ ...newClient, notes: e.target.value })}
                placeholder="Additional notes..."
                className="w-full min-h-[80px] px-3 py-2 text-sm rounded-md border border-input bg-background disabled:opacity-70"
              />
            </div>

            <div className="flex gap-2 pt-4">
              <Button variant="outline" className="flex-1" onClick={dismiss}>
                {locked ? 'Close' : 'Cancel'}
              </Button>
              <Button className="flex-1" onClick={handleAddClient} disabled={saving}>
                {saving ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
                {locked ? 'Retry uploads' : 'Add Client'}
              </Button>
            </div>
          </CardContent>
        </Card>
      </motion.div>
    </motion.div>
  );
}
