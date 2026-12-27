export interface ClientDetail {
  id: string;
  user_id: string | null;
  lead_id: string | null;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  status: string;
  notes: string | null;
  notes_unreadable?: boolean;
  converted_at: string | null;
  created_at: string;
  user_name: string | null;
  street_address?: string | null;
  city?: string | null;
  state?: string | null;
  zip_code?: string | null;
  date_of_birth?: string | null;
  ssn_last_4?: string | null;
  assigned_to?: string | null;
  archived_at?: string | null;
}

export interface CreditReport {
  id: string;
  file_name: string;
  file_type: string;
  file_url: string;
  file_size: number;
  bureau: string | null;
  report_date: string | null;
  parse_status: string;
  parser_review_status?: string | null;
  retry_work?: 'approval' | 'billing' | null;
  /** Set only while the report waits for staff review. */
  review_counts?: { accounts: number; items: number } | null;
  /** Other reports whose unfinished review can hold back this report's billing checks. */
  billing_waits_on?: Array<{ file_name: string; rejected: boolean }>;
  is_annual_disclosure?: boolean;
  uploaded_at: string | null;
}

export interface CreditAnalysis {
  id: string;
  score_transunion: number | null;
  score_experian: number | null;
  score_equifax: number | null;
  total_accounts: number;
  open_accounts: number;
  closed_accounts: number;
  total_debt: number;
  total_credit_limit: number;
  utilization_percent: number | null;
  derogatory_count: number;
  collections_count: number;
  late_payment_count: number;
  inquiry_count: number;
  created_at: string | null;
  recommendations?: string[];
}

export interface Dispute {
  id: string;
  item_kind?: 'tradeline' | 'personal_info' | 'inquiry' | 'secondary_bureau' | null;
  item_id?: string | null;
  bureau: string;
  dispute_reason: string;
  dispute_type: string;
  status: string;
  round: number;
  sent_at: string | null;
  outcome: string | null;
  created_at: string | null;
  /** Who the letter is addressed to; a company letter's `bureau` was never contacted. */
  target_recipient?: string | null;
  company_letter?: boolean;
  creditor_name?: string | null;
}

export interface CreditAccount {
  id: string;
  creditor_name: string;
  account_number: string | null;
  account_type: string | null;
  account_status: string | null;
  balance: number | null;
  credit_limit: number | null;
  payment_status: string | null;
  payment_history_grid?: Record<string, Record<string, string>> | null;
  date_opened: string | null;
  bureau: string | null;
  bureaus?: string[];
  on_transunion?: boolean;
  on_experian?: boolean;
  on_equifax?: boolean;
  transunion_date?: string | null;
  experian_date?: string | null;
  equifax_date?: string | null;
  transunion_balance?: number | null;
  experian_balance?: number | null;
  equifax_balance?: number | null;
  is_negative: boolean;
  risk_level: string | null;
}

export interface NegativeItem {
  id: string;
  item_type: string;
  creditor_name: string;
  original_creditor: string | null;
  amount: number | null;
  date_reported: string | null;
  bureau: string | null;
  bureaus?: string[];
  on_transunion?: boolean;
  on_experian?: boolean;
  on_equifax?: boolean;
  transunion_date?: string | null;
  experian_date?: string | null;
  equifax_date?: string | null;
  transunion_status?: string | null;
  experian_status?: string | null;
  equifax_status?: string | null;
  risk_severity: string;
  recommended_action: string | null;
  dispute_reason: string | null;
}

export interface ClientNote {
  id: string;
  client_id: string;
  author_id: string | null;
  author_name: string | null;
  content: string;
  created_at: string | null;
}

export interface Task {
  id: string;
  client_id: string | null;
  title: string;
  description: string | null;
  status: 'todo' | 'in_progress' | 'review' | 'done';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  due_date: string | null;
  created_at: string | null;
}

export interface ScoreHistory {
  id: string;
  score_transunion: number | null;
  score_experian: number | null;
  score_equifax: number | null;
  average_score: number | null;
  source: string;
  notes: string | null;
  recorded_at: string | null;
}

export interface ClientReadiness {
  has_portal_user: boolean;
  has_signed_agreement: boolean;
  has_credit_report: boolean;
  has_analyzed_report: boolean;
  has_engagement: boolean;
  has_disputes: boolean;
  unfinished_client_tasks: number;
  blocking_tasks: number;
  is_ready_for_round: boolean;
  at_risk?: boolean;
  waiting_on_client_days?: number | null;
}

export type ClientDisputeStatus =
  | 'not_started'
  | 'waiting_on_client'
  | 'with_bureaus'
  | 'analyzing_results'
  | 'completed';

export const DISPUTE_STATUS_LABELS: Record<ClientDisputeStatus, string> = {
  not_started: 'Not started',
  waiting_on_client: 'Waiting on client',
  with_bureaus: 'With bureaus',
  analyzing_results: 'Analyzing results',
  completed: 'Completed',
};

export const DISPUTE_STATUS_CLASSES: Record<ClientDisputeStatus, string> = {
  not_started: 'bg-muted text-muted-foreground border-border',
  waiting_on_client: 'bg-warning/10 text-warning border-warning/30',
  with_bureaus: 'bg-secondary/10 text-secondary border-secondary/30',
  analyzing_results: 'bg-secondary/10 text-secondary border-secondary/30',
  completed: 'bg-success/10 text-success border-success/30',
};

export function appearsOnBureau(
  item: { bureau: string | null; on_transunion?: boolean; on_experian?: boolean; on_equifax?: boolean; bureaus?: string[] },
  bureau: string,
): boolean {
  const bureauLower = bureau.toLowerCase();
  if (bureauLower === 'transunion' && item.on_transunion !== undefined) return item.on_transunion;
  if (bureauLower === 'experian' && item.on_experian !== undefined) return item.on_experian;
  if (bureauLower === 'equifax' && item.on_equifax !== undefined) return item.on_equifax;
  if (item.bureaus && item.bureaus.length > 0) return item.bureaus.includes(bureauLower);
  return item.bureau?.toLowerCase() === bureauLower;
}

export function deriveDisputeStatus(
  disputes: Dispute[],
  readiness: ClientReadiness | null,
): ClientDisputeStatus {
  if (!disputes || disputes.length === 0) {
    return readiness && !readiness.is_ready_for_round ? 'waiting_on_client' : 'not_started';
  }
  const sentOrInProgress = disputes.filter((d) => ['sent', 'in_progress'].includes(d.status));
  const unresolvedSent = sentOrInProgress.filter((d) => !d.outcome);
  if (unresolvedSent.length > 0) return 'with_bureaus';
  const resolved = disputes.filter((d) => d.status === 'resolved' || ['deleted', 'verified', 'updated'].includes(d.outcome ?? ''));
  if (resolved.length > 0 && (!readiness || !readiness.is_ready_for_round)) return 'analyzing_results';
  if (resolved.length > 0) return 'completed';
  return readiness && !readiness.is_ready_for_round ? 'waiting_on_client' : 'not_started';
}

export function getScoreColor(score: number | null) {
  if (!score) return 'text-muted-foreground';
  if (score >= 700) return 'text-success';
  if (score >= 620) return 'text-warning';
  return 'text-destructive';
}

export function getRiskSeverityColor(severity: string) {
  switch (severity) {
    case 'severe': return 'text-destructive bg-destructive/10';
    case 'high': return 'text-destructive bg-destructive/10';
    case 'medium': return 'text-warning bg-warning/10';
    case 'low': return 'text-success bg-success/10';
    default: return 'text-muted-foreground bg-muted';
  }
}

export function isTaskOverdue(dueDate: string | null, status: string) {
  if (!dueDate || status === 'done') return false;
  return new Date(dueDate) < new Date();
}

export const statusOptions = ['pending', 'active', 'paused', 'completed', 'cancelled'];
export const bureauOptions = ['transunion', 'experian', 'equifax', 'combined'];

/** Formats a possibly missing date; a null or unparseable value shows a dash rather than "Invalid Date". */
export function formatDate(value: string | null | undefined, options?: Intl.DateTimeFormatOptions, withTime = false): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return withTime ? date.toLocaleString(undefined, options) : date.toLocaleDateString(undefined, options);
}
