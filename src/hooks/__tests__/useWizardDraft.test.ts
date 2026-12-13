import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  useWizardDraft,
  recoverWizardDraft,
  getDraftMetadata,
  hasDraft,
  clearWizardDraftMemory,
  type WizardDraftData,
} from '../useWizardDraft';

const draft: WizardDraftData = {
  selectedClientId: 'client-1',
  clientSearch: 'Jane Doe',
  selectedItems: ['a', 'b'],
  selectedPersonalItems: ['p'],
  itemDisputeInstructions: new Map([['a', { itemId: 'a', instructionType: 'custom', customText: 'SSN 123-45-6789 is wrong' }]]),
  currentStep: 2,
};

let setItemSpy: ReturnType<typeof vi.spyOn>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const { result } = renderHook(() => useWizardDraft());
  act(() => result.current.clearDraft());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useWizardDraft', () => {
  it('never writes to localStorage or sessionStorage and never calls the network', async () => {
    const { result, unmount } = renderHook(() => useWizardDraft('client-1'));

    await act(async () => {
      await result.current.saveDraft(draft, { clientName: 'Jane Doe' });
    });
    act(() => result.current.setupAutoSave(draft, { clientName: 'Jane Doe' }));
    await act(async () => {
      vi.advanceTimersByTime(65_000);
    });
    act(() => result.current.clearDraft());
    unmount();

    // Storage.prototype covers both localStorage and sessionStorage.
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the draft in memory for the same client only', async () => {
    const { result } = renderHook(() => useWizardDraft('client-1'));
    await act(async () => {
      await result.current.saveDraft(draft);
    });

    expect(hasDraft('client-1')).toBe(true);
    expect(hasDraft('client-2')).toBe(false);
    expect(await recoverWizardDraft('client-2')).toBeNull();
    expect(getDraftMetadata()?.itemCount).toBe(3);

    let loaded: WizardDraftData | null = null;
    act(() => {
      loaded = result.current.loadDraft();
    });
    expect(loaded).toEqual(draft);
    expect(result.current.draftExists).toBe(true);
  });

  it('clearDraft drops the in-memory draft', async () => {
    const { result } = renderHook(() => useWizardDraft('client-1'));
    await act(async () => {
      await result.current.saveDraft(draft);
    });
    act(() => result.current.clearDraft());

    expect(hasDraft()).toBe(false);
    expect(getDraftMetadata()).toBeNull();
    expect(result.current.getLastSavedText()).toBe('Never');
  });

  it('clearWizardDraftMemory drops the draft without a mounted hook (sign-out)', async () => {
    const { result, unmount } = renderHook(() => useWizardDraft('client-1'));
    await act(async () => {
      await result.current.saveDraft(draft);
    });
    unmount();

    clearWizardDraftMemory();

    expect(hasDraft()).toBe(false);
    expect(getDraftMetadata()).toBeNull();
    expect(await recoverWizardDraft()).toBeNull();
  });

  it('reports a recent save as Just now', async () => {
    const { result } = renderHook(() => useWizardDraft('client-1'));
    await act(async () => {
      await result.current.saveDraft(draft);
    });
    expect(result.current.getLastSavedText()).toBe('Just now');
  });
});
