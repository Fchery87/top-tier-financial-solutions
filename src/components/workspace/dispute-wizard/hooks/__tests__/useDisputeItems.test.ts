import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { useDisputeItems } from '../useDisputeItems';

vi.mock('sonner', () => ({ toast: { info: vi.fn() } }));

afterEach(() => vi.unstubAllGlobals());

it('deselects an account that a reload of the same client no longer lists, and says so', async () => {
  const answer = (ids: string[]) => ({ ok: true, json: async () => ({ negative_items: ids.map(id => ({ id })) }) });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(answer(['a', 'b'])).mockResolvedValue(answer(['a'])));
  const { result } = renderHook(() => useDisputeItems({ getGenerationMethod: () => 'template', setSelectedClient: vi.fn(), setItemDisputeInstructions: vi.fn() }));

  await act(async () => { await result.current.fetchNegativeItems('client'); });
  act(() => result.current.setSelectedItems(['a', 'b']));
  await act(async () => { await result.current.fetchNegativeItems('client'); });

  expect(result.current.selectedItems).toEqual(['a']);
  expect(toast.info).toHaveBeenCalledExactlyOnceWith("1 selected account is no longer on this client's file and was deselected.");

  await act(async () => { await result.current.fetchNegativeItems('client'); });
  expect(toast.info).toHaveBeenCalledTimes(1);
});
