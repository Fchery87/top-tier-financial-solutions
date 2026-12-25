export interface AuditReportStatus {
  has_report: boolean;
  client_name?: string;
  report_date?: string;
  scores?: {
    transunion: number | null;
    experian: number | null;
    equifax: number | null;
  } | null;
}

export interface Document {
  id: string;
  file_name: string;
  file_type: string;
  document_type: string;
  mime_type: string | null;
  file_size: number | null;
  uploaded_by: 'client' | 'staff';
  review_status: 'pending_review' | 'accepted' | 'rejected';
  rejection_reason: string | null;
  created_at: string;
  reviewed_at: string | null;
}

export interface PortalDispute {
  id: string;
  bureau: string;
  status: string;
  round: number;
  creditor_name: string;
  item_type: string | null;
  sent_at: string | null;
  response_deadline: string | null;
  outcome: string | null;
  outcome_date: string | null;
  created_at: string | null;
}

export interface DisputeStats {
  total: number;
  in_progress: number;
  deleted: number;
  awaiting: number;
}

export interface ScoreHistoryEntry {
  id: string;
  score_transunion: number | null;
  score_experian: number | null;
  score_equifax: number | null;
  average_score: number | null;
  recorded_at: string;
}

export interface ScoreSummary {
  current_average: number | null;
  starting_average: number | null;
  total_change: number;
  current_scores: {
    transunion: number | null;
    experian: number | null;
    equifax: number | null;
  };
  records_count: number;
}

export interface PortalTask {
  id: string;
  title: string;
  description: string | null;
  status: 'todo' | 'in_progress' | 'review' | 'done';
  priority: 'low' | 'medium' | 'high' | 'urgent';
  due_date: string | null;
  is_blocking: boolean;
  created_at: string | null;
}

export interface LetterForApproval {
  approval_id: string | null;
  dispute_id: string;
  bureau: string;
  round: number | null;
  status: 'pending' | 'approved' | 'rejected';
  /** True once the letter has gone out. */
  sent: boolean;
  creditor_name: string;
  letter_content: string | null;
  letter_unreadable?: boolean;
  created_at: string | null;
  approved_at: string | null;
  rejected_at: string | null;
}

export interface PortalFeedbackEntry {
  id: string;
  context: string;
  rating: number | null;
  comment: string | null;
  created_at: string | null;
}
