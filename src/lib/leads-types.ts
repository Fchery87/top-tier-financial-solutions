import type { consultationStatusEnum } from '@/db/schema';

/** Lead status, derived from the `consultationstatus` enum in db/schema.ts. */
export type ConsultationStatus = (typeof consultationStatusEnum.enumValues)[number];

/** A contact form lead as `/api/workspace/leads` returns it (snake_case). */
export interface ContactFormSubmission {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone_number: string | null;
  message: string | null;
  source_page_slug: string | null;
  status: ConsultationStatus;
  requested_at: string;
  updated_at: string;
}
