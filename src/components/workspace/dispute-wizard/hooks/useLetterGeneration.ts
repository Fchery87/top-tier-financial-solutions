import * as React from 'react';
import type { GeneratedLetter } from '../types';
import { letterGenerationNotice } from '@/lib/letter-generation-notice';
import type { LetterGenerationRequestPlan } from '../types/letter-generation';
import { HighRiskConfirmationRequiredError } from '../services/highRiskClaims';
import { checkLetterHistory } from '@/components/workspace/disputes/letter-history-check';
import { BureauHistoryRefusalError } from '../services/historyQuestions';

/** A request body that carries a history answer (see `StaffFactsFields`). */
const HISTORY_ANSWER = /"(?:earlierResult|differentItem)":/;

const HISTORY_NOT_CHECKED = 'It could not be checked whether the dispute history behind this letter has changed. Generate again before you use it.';

interface GenerateLettersFromPlanOptions {
  onError?: (error: unknown, request: LetterGenerationRequestPlan) => void;
}

interface GenerateLettersFromPlanResult {
  letters: GeneratedLetter[];
}

export function useLetterGeneration() {
  const [generatedLetters, setGeneratedLetters] = React.useState<GeneratedLetter[]>([]);
  const [generating, setGenerating] = React.useState(false);
  const [generationProgress, setGenerationProgress] = React.useState(0);
  // Drafts saved by a run in which another failed, by request: a retry reuses them instead of saving second drafts.
  const savedRef = React.useRef(new Map<string, string>());
  const lettersRef = React.useRef<GeneratedLetter[]>([]);
  React.useEffect(() => { lettersRef.current = generatedLetters; }, [generatedLetters]);

  const generateLettersFromPlan = React.useCallback(async (
    requests: LetterGenerationRequestPlan[],
    options: GenerateLettersFromPlanOptions = {},
  ): Promise<GenerateLettersFromPlanResult> => {
    setGenerating(true);
    setGenerationProgress(0);

    const letters: GeneratedLetter[] = [];
    let completed = 0;
    const totalLetters = requests.length;

    let failed = false;
    for (const request of requests) {
      const signature = JSON.stringify(request.body);
      // The letter as it is now, so an edit made after the first run is kept.
      const saved = lettersRef.current.find(letter => letter.id === savedRef.current.get(signature));
      // A letter written from staff's history answers is reused only while that history holds. Otherwise it is asked
      // for again, and the server says what to answer now. Copying and downloading check too (useLetterExportActions).
      const history = saved && HISTORY_ANSWER.test(signature) ? await checkLetterHistory(saved.id) : null;
      const outdated = history !== null && history.ok && history.issue !== null;
      if (outdated) savedRef.current.delete(signature);
      if (saved && !outdated) {
        // The letter and any edit in it are kept, and staff are told it was not checked.
        const earlierNotice = saved.generationNotice?.replace(HISTORY_NOT_CHECKED, '').trim();
        const notice = [earlierNotice, history?.ok === false ? HISTORY_NOT_CHECKED : ''].filter(Boolean).join(' ');
        letters.push({ ...saved, generationNotice: notice || undefined });
        completed++;
        setGenerationProgress(Math.round((completed / totalLetters) * 100));
        continue;
      }
      try {
        const response = await fetch('/api/workspace/disputes/drafts/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request.body),
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          const confirmationError = HighRiskConfirmationRequiredError.fromResponse(response.status, data, request.items);
          if (confirmationError) throw confirmationError;
          const historyError = BureauHistoryRefusalError.fromResponse(response.status, data);
          if (historyError) throw historyError;
          const violations: string[] = Array.isArray(data.violations) ? data.violations : [];
          const message = typeof data.error === 'string' ? data.error : 'Failed to generate dispute draft';
          throw new Error([message, ...violations].join(' '));
        }

        if (typeof data.dispute_id !== 'string' || typeof data.letter_content !== 'string') {
          throw new Error('Generated draft response was incomplete');
        }

        letters.push({
          id: data.dispute_id,
          bureau: request.bureau,
          itemId: request.itemId,
          itemIds: request.itemIds,
          itemKind: request.itemKind,
          items: request.items,
          content: data.letter_content,
          combined: request.combined,
          revision: typeof data.revision === 'number' ? data.revision : undefined,
          librarySelection: data.library_selection,
          generationNotice: [
            letterGenerationNotice(data.generation_source, data.generation_failure_reason),
            ...(Array.isArray(data.warnings) ? data.warnings : []),
          ].filter(Boolean).join(' ') || undefined,
        });
        savedRef.current.set(signature, data.dispute_id);
      } catch (error) {
        failed = true;
        options.onError?.(error, request);
      }

      completed++;
      setGenerationProgress(totalLetters === 0 ? 0 : Math.round((completed / totalLetters) * 100));
    }

    // Every letter saved: a later run is a deliberate new one.
    if (!failed) savedRef.current.clear();
    lettersRef.current = letters;
    setGeneratedLetters(letters);
    setGenerating(false);

    return { letters };
  }, []);

  return {
    generatedLetters,
    setGeneratedLetters,
    generating,
    setGenerating,
    generationProgress,
    setGenerationProgress,
    generateLettersFromPlan,
  };
}
