'use client';

import * as React from 'react';
import { toast } from 'sonner';
import PortalFeedbackCard from '@/components/portal/PortalFeedbackCard';
import type { PortalFeedbackEntry } from '@/components/portal/types';

/** The overall portal rating, moved from the old dashboard sidebar to Preferences. */
export default function PortalFeedback() {
  const [entry, setEntry] = React.useState<PortalFeedbackEntry | null>(null);
  const [rating, setRating] = React.useState<number | null>(null);
  const [comment, setComment] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);

  React.useEffect(() => {
    void (async () => {
      try {
        const response = await fetch('/api/portal/feedback?context=portal_overall');
        if (!response.ok) return;
        const body = await response.json();
        const existing = (body.feedback && body.feedback[0]) || null;
        setEntry(existing);
        setRating(existing?.rating ?? null);
      } catch {
        // Optional card; nothing to show on failure.
      }
    })();
  }, []);

  const submit = async () => {
    if (!rating) { toast.error('Please select a rating from 1 to 5.'); return; }
    setSubmitting(true);
    try {
      const response = await fetch('/api/portal/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ context: 'portal_overall', rating, comment: comment.trim() || null }),
      });
      if (!response.ok) { toast.error('Failed to submit feedback'); return; }
      setEntry(await response.json());
    } catch {
      toast.error('Failed to submit feedback');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <PortalFeedbackCard
      feedbackEntry={entry}
      feedbackRating={rating}
      feedbackComment={comment}
      submittingFeedback={submitting}
      onRatingChange={setRating}
      onCommentChange={setComment}
      onSubmit={submit}
    />
  );
}
