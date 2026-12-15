'use client';

import * as React from 'react';
import { motion } from 'framer-motion';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { getSafeFullName, getSafeInitials } from '@/lib/client-utils';
import { ConvertLeadAction } from '@/components/workspace/leads/ConvertLeadAction';

interface Lead {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone_number: string | null;
  message: string | null;
  status: string;
  requested_at: string;
}

interface EditClientModalProps {
  open: boolean;
  onClose: () => void;
  onConverted: () => void;
}

/** "Convert Lead" on the Clients page: lists qualified leads, each converted through the transactional convert route. */
export function EditClientModal({ open, onClose, onConverted }: EditClientModalProps) {
  const [leads, setLeads] = React.useState<Lead[]>([]);

  const fetchLeads = React.useCallback(async () => {
    try {
      const response = await fetch('/api/workspace/leads?page=1&limit=100&status=qualified');
      if (response.ok) {
        const data = await response.json();
        setLeads(data.items.filter((l: Lead) => l.status === 'qualified'));
      }
    } catch {
      setLeads([]);
    }
  }, []);

  React.useEffect(() => {
    if (open) {
      fetchLeads();
    }
  }, [open, fetchLeads]);

  if (!open) return null;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <motion.div
        initial={{ scale: 0.95, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.95, opacity: 0 }}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg"
      >
        <Card className="bg-card border-border shadow-2xl max-h-[80vh] overflow-hidden flex flex-col">
          <CardHeader>
            <CardTitle>Convert Lead to Client</CardTitle>
            <CardDescription>Select a qualified lead to convert into an active client.</CardDescription>
          </CardHeader>
          <CardContent className="flex-1 overflow-y-auto space-y-3">
            {leads.length === 0 ? (
              <p className="text-center text-muted-foreground py-8">
                No qualified leads available for conversion.
              </p>
            ) : (
              leads.map((lead) => (
                <div
                  key={lead.id}
                  className="p-4 rounded-lg border border-border"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-center gap-3">
                      <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-muted font-mono text-xs font-semibold text-foreground">
                        {getSafeInitials(lead.first_name, lead.last_name)}
                      </div>
                      <div>
                        <p className="font-medium">{getSafeFullName(lead.first_name, lead.last_name)}</p>
                        <p className="text-xs text-muted-foreground">{lead.email || '—'}</p>
                      </div>
                    </div>
                    <ConvertLeadAction leadId={lead.id} compact onConverted={() => { onClose(); onConverted(); }} />
                  </div>
                  {lead.message && (
                    <p className="text-sm text-muted-foreground mt-2 line-clamp-2">{lead.message}</p>
                  )}
                </div>
              ))
            )}
            <div className="flex gap-2 pt-4 border-t border-border">
              <Button variant="outline" className="flex-1" onClick={onClose}>
                Close
              </Button>
            </div>
          </CardContent>
        </Card>
      </motion.div>
    </motion.div>
  );
}
