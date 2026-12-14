'use client';

import * as React from 'react';
import Link from 'next/link';
import { Card, CardContent } from '@/components/ui/Card';
import { AdminPageHeader } from '@/components/workspace/AdminPageHeader';
import { BillingStatsCards } from '@/components/workspace/billing/BillingStatsCards';
import { InvoiceList } from '@/components/workspace/billing/InvoiceList';

interface Invoice {
  id: string;
  client_id: string;
  invoice_number: string;
  amount: number;
  status: string;
  services_rendered: string | null;
  services_rendered_at: string | null;
  description: string | null;
  due_date: string | null;
  paid_at: string | null;
  payment_method: string | null;
  created_at: string;
  client_name: string;
  client_email: string;
}

interface BillingStats {
  total_invoices: number;
  total_revenue: number;
  pending_amount: number;
}

export default function BillingPage() {
  const [invoices, setInvoices] = React.useState<Invoice[]>([]);
  const [stats, setStats] = React.useState<BillingStats | null>(null);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    const fetchInvoices = async () => {
      try {
        const response = await fetch('/api/workspace/billing?type=invoices&limit=100');
        if (response.ok) {
          const data = await response.json();
          setInvoices(data.items);
          setStats(data.stats);
        }
      } catch (error) {
        console.error('Error fetching invoices:', error);
      } finally {
        setLoading(false);
      }
    };
    void fetchInvoices();
  }, []);

  return (
    <div className="space-y-6">
      <AdminPageHeader
        eyebrow="Case Management"
        title="Billing & Invoices"
        description="Pay-per-deletion and Credit Audit invoices. Open an invoice to work on it from the client's Billing tab."
      />

      <BillingStatsCards stats={stats} />

      <Card className="border-warning/25 bg-warning/[0.06]">
        <CardContent className="p-4">
          <p className="text-sm text-muted-foreground">
            <strong className="text-warning">CROA Compliance:</strong> The Credit Repair Organizations Act
            prohibits collecting fees before services are rendered. Deletions are billed only after staff verify
            each one, and Credit Audits only after the report is released. Prices come from the{' '}
            <Link href="/workspace/settings/fee-schedules" className="font-medium text-secondary underline underline-offset-2">
              fee schedules
            </Link>
            .
          </p>
        </CardContent>
      </Card>

      <InvoiceList invoices={invoices} loading={loading} />
    </div>
  );
}
