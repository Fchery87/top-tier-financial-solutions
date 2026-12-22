import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useDisputeItems } from '../useDisputeItems';

afterEach(() => vi.unstubAllGlobals());

it('deselects an account that a reload of the same client no longer lists', async () => {
  const answer = (ids: string[]) => ({ ok: true, json: async () => ({ negative_items: ids.map(id => ({ id })) }) });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(answer(['a', 'b'])).mockResolvedValueOnce(answer(['a'])));
  const { result } = renderHook(() => useDisputeItems({ getGenerationMethod: () => 'template', setSelectedClient: vi.fn(), setItemDisputeInstructions: vi.fn() }));

  await act(async () => { await result.current.fetchNegativeItems('client'); });
  act(() => result.current.setSelectedItems(['a', 'b']));
  await act(async () => { await result.current.fetchNegativeItems('client'); });

  expect(result.current.selectedItems).toEqual(['a']);
});
