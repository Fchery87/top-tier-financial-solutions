import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLetterGeneration } from '../hooks/useLetterGeneration';
import { BureauHistoryRefusalError } from '../services/historyQuestions';
import type { LetterGenerationRequestPlan } from '../types/letter-generation';

const plan = (id: string) => ({ key: id, bureau: 'experian', combined: false, itemId: id, items: [], body: { id } }) as unknown as LetterGenerationRequestPlan;
const ok = (id: string) => new Response(JSON.stringify({ dispute_id: `d-${id}`, letter_content: `letter ${id}` }), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe('retrying after a partial failure', () => {
  it('asks again only for the letters that failed', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(ok('a'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'no' }), { status: 500 }))
      .mockResolvedValueOnce(ok('b'))
      .mockResolvedValueOnce(ok('a2'))
      .mockResolvedValueOnce(ok('b2'));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useLetterGeneration());
    const run = () => act(async () => { await result.current.generateLettersFromPlan([plan('a'), plan('b')]); });

    await run();
    await run();

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.generatedLetters.map(letter => letter.id)).toEqual(['d-a', 'd-b']);

    // Everything saved: asking again is a new run.
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  describe('a saved letter that carries a history answer', () => {
    const answered = { ...plan('a'), body: { id: 'a', staffFactsByItem: { 'item-1': { earlierResult: { disputeId: 'd-1', result: 'verified' } } } } } as unknown as LetterGenerationRequestPlan;
    const history = (issue: string | null) => new Response(JSON.stringify({ history_issue: issue }), { status: 200 });
    const failed = () => new Response(JSON.stringify({ error: 'no' }), { status: 500 });

    async function retry(check: Response) {
      const fetchMock = vi.fn().mockResolvedValueOnce(ok('a')).mockResolvedValueOnce(failed()).mockResolvedValueOnce(check).mockImplementation(async () => ok('new'));
      vi.stubGlobal('fetch', fetchMock);
      const { result } = renderHook(() => useLetterGeneration());
      await act(async () => { await result.current.generateLettersFromPlan([answered, plan('b')]); });
      act(() => result.current.setGeneratedLetters(letters => letters.map(letter => ({ ...letter, content: 'edited by staff' }))));
      await act(async () => { await result.current.generateLettersFromPlan([answered, plan('b')]); });
      expect(String(fetchMock.mock.calls[2][0])).toBe('/api/workspace/disputes/d-a/letter');
      return result.current.generatedLetters;
    }

    it('is reused with staff edits while its history holds', async () => {
      const letters = await retry(history(null));
      expect(letters.map(letter => [letter.id, letter.content])).toEqual([['d-a', 'edited by staff'], ['d-new', 'letter new']]);
    });

    it('is asked for again once its history changed', async () => {
      const letters = await retry(history('The dispute history changed.'));
      expect(letters.map(letter => letter.content)).toEqual(['letter new', 'letter new']);
    });

    it('is kept when the check itself fails, since copying and downloading check again', async () => {
      const [letter] = await retry(failed());
      expect(letter.content).toBe('edited by staff');
      expect(letter.generationNotice).toMatch(/could not be checked/);
    });
  });

  it('surfaces BureauHistoryRefusalError on 422 and reuses already-generated letters when the refused bureau is answered', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(ok('a'))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: 'The dispute sent on 10/1/2026 covered several items.',
        code: 'BUREAU_TEMPLATE_REFUSED',
        missing_fact: 'response result',
        history_questions: [{
          item_id: 'item-1',
          bureau: 'equifax',
          question: 'earlier_result',
          disputes: [{ id: 'd-eq-1', sent_date: '2026-10-01' }],
        }],
      }), { status: 422 }))
      .mockResolvedValueOnce(ok('b-answered'));
    vi.stubGlobal('fetch', fetchMock);
    const errors: unknown[] = [];
    const { result } = renderHook(() => useLetterGeneration());
    const expPlan = plan('a');
    const eqPlan1 = { ...plan('b'), bureau: 'equifax', body: { id: 'b' } } as unknown as LetterGenerationRequestPlan;
    const eqPlan2 = { ...plan('b'), bureau: 'equifax', body: { id: 'b', staffFactsByItem: { 'item-1': { earlierResult: { disputeId: 'd-eq-1', result: 'verified' } } } } } as unknown as LetterGenerationRequestPlan;

    await act(async () => {
      await result.current.generateLettersFromPlan([expPlan, eqPlan1], { onError: error => errors.push(error) });
    });

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(BureauHistoryRefusalError);
    expect((errors[0] as BureauHistoryRefusalError).questions).toEqual([{
      itemId: 'item-1',
      bureau: 'equifax',
      kind: 'earlier_result',
      disputes: [{ id: 'd-eq-1', sentDate: '2026-10-01' }],
    }]);
    expect(result.current.generatedLetters.map(letter => letter.id)).toEqual(['d-a']);

    // Retry with equifax answered: experian is reused from cache and only equifax is fetched
    await act(async () => {
      await result.current.generateLettersFromPlan([expPlan, eqPlan2]);
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current.generatedLetters.map(letter => letter.id)).toEqual(['d-a', 'd-b-answered']);
  });
});
