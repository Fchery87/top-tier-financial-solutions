import type { ClientCore, ClientCreditData } from '@/lib/client-workspace/loaders';
import type {
  ClientDetail, CreditAccount, CreditAnalysis, CreditReport, Dispute, NegativeItem, ScoreHistory,
} from '@/components/workspace/client-detail/types';

/**
 * Loader rows come straight from nullable database columns. The tab components expect the stricter shapes the
 * old client-side zod parse enforced, so nulls get the same neutral defaults here, once, on the server.
 */
const text = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : String(value));

export const toClientDetail = (client: ClientCore['client']): ClientDetail => ({
  ...client,
  first_name: text(client.first_name),
  last_name: text(client.last_name),
  phone: typeof client.phone === 'string' ? client.phone : null,
  status: text(client.status),
  created_at: text(client.created_at),
});

export const toCreditReports = (reports: ClientCore['credit_reports']): CreditReport[] =>
  reports.map((r) => ({ ...r, file_size: r.file_size ?? 0, parse_status: text(r.parse_status), uploaded_at: text(r.uploaded_at) }));

export const toCreditAnalysis = (analysis: ClientCore['latest_analysis']): CreditAnalysis | null =>
  analysis
    ? {
        ...analysis,
        total_accounts: analysis.total_accounts ?? 0,
        open_accounts: analysis.open_accounts ?? 0,
        closed_accounts: analysis.closed_accounts ?? 0,
        total_debt: analysis.total_debt ?? 0,
        total_credit_limit: analysis.total_credit_limit ?? 0,
        derogatory_count: analysis.derogatory_count ?? 0,
        collections_count: analysis.collections_count ?? 0,
        late_payment_count: analysis.late_payment_count ?? 0,
        inquiry_count: analysis.inquiry_count ?? 0,
        created_at: text(analysis.created_at),
      }
    : null;

export const toScoreHistory = (history: ClientCore['score_history']): ScoreHistory[] =>
  history.map((s) => ({ ...s, source: text(s.source), recorded_at: text(s.recorded_at) }));

export const toDisputes = (disputes: ClientCreditData['disputes']): Dispute[] =>
  disputes.map((d) => ({
    ...d,
    dispute_type: text(d.dispute_type),
    status: text(d.status),
    round: d.round ?? 1,
    created_at: text(d.created_at),
  }));

export const toNegativeItems = (items: ClientCreditData['negative_items']): NegativeItem[] =>
  items.map((n) => ({ ...n, creditor_name: text(n.creditor_name), risk_severity: text(n.risk_severity) }));

export const toCreditAccounts = (accounts: ClientCreditData['credit_accounts']): CreditAccount[] =>
  accounts.map((a) => ({ ...a, creditor_name: text(a.creditor_name), is_negative: a.is_negative ?? false }));
