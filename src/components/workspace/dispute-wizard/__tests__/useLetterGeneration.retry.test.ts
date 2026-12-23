import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLetterGeneration } from '../hooks/useLetterGeneration';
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
});
