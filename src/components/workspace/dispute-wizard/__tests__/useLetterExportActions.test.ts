import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { useLetterExportActions } from '../hooks/useLetterExportActions';

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

describe('copying and downloading a letter', () => {
  const writeText = vi.fn();
  const createObjectURL = vi.fn(() => 'blob:letter');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
  });
  afterEach(() => vi.unstubAllGlobals());

  async function exportBoth(response: Response) {
    vi.stubGlobal('fetch', vi.fn(async () => response.clone()));
    const { result } = renderHook(() => useLetterExportActions());
    await result.current.copyToClipboard('Letter text', 'dispute-1');
    await result.current.downloadLetter('Letter text', 'letter.txt', 'dispute-1');
  }

  it('goes ahead while the history the letter relies on holds', async () => {
    await exportBoth(new Response(JSON.stringify({ history_issue: null }), { status: 200 }));
    expect(writeText).toHaveBeenCalledWith('Letter text');
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    ['the history changed', new Response(JSON.stringify({ history_issue: 'The dispute history changed.' }), { status: 200 }), 'The dispute history changed.'],
    ['the answer says nothing about the history', new Response('{}', { status: 200 }), 'This letter could not be checked. Try again.'],
    ['the answer is not one it knows', new Response(JSON.stringify({ history_issue: false }), { status: 200 }), 'This letter could not be checked. Try again.'],
    ['the check fails', new Response('{}', { status: 500 }), 'This letter could not be checked. Try again.'],
  ])('is stopped with a reason when %s', async (_label, response, message) => {
    await exportBoth(response);
    expect(writeText).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(message);
  });
});
