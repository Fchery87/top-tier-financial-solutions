/** A recovered draft whose personal-information or inquiry items have left the file says so. Invented data. */
import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { useDisputeItems } from '../hooks/useDisputeItems';
import { WizardModals } from '../WizardModals';

const contextMock = vi.hoisted(() => vi.fn());
vi.mock('../WizardContext', () => ({ useWizardContext: contextMock }));
vi.mock('sonner', () => ({ toast: { info: vi.fn() } }));

afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it('knows which saved personal-information and inquiry ids are still on the file', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ negative_items: [], personal_info_disputes: [{ id: 'p1' }], inquiry_disputes: [{ id: 'q1' }] }) })));
  const { result } = renderHook(() => useDisputeItems({ getGenerationMethod: () => 'template', setSelectedClient: vi.fn(), setItemDisputeInstructions: vi.fn() }));
  await act(async () => { await result.current.fetchNegativeItems('client'); });

  expect(result.current.keepLoadedItems(['p1', 'p2'], 'personal')).toEqual(['p1']);
  expect(result.current.keepLoadedItems(['q2', 'q1'], 'inquiry')).toEqual(['q1']);
});

it('tells staff which saved items are missing when the draft is resumed', async () => {
  const kept: Record<string, string[]> = { account: ['a1'], personal: [], inquiry: ['q1'] };
  const setters = { setSelectedItems: vi.fn(), setSelectedPersonalItems: vi.fn(), setSelectedInquiryItems: vi.fn() };
  const draft = { selectedItems: ['a1'], selectedPersonalItems: ['p1'], selectedInquiryItems: ['q1', 'q2', 'q3'] };
  contextMock.mockReturnValue(new Proxy({
    showDraftRecovery: true, draftMetadata: { lastSavedAt: new Date().toISOString(), itemCount: 5 },
    wizardDraft: { loadDraft: () => draft, clearDraft: vi.fn() },
    keepLoadedItems: (_ids: string[], kind: string = 'account') => kept[kind],
    failedAnalysisItems: new Set<string>(), selectedReasonCodes: [], evidenceDocuments: [],
    ...setters,
  } as Record<string, unknown>, { get: (target, key: string) => key in target ? target[key] : key.startsWith('set') || key.startsWith('handle') || key.startsWith('fetch') ? vi.fn() : undefined }));

  render(<WizardModals />);
  fireEvent.click(screen.getByRole('button', { name: 'Resume Draft' }));

  await waitFor(() => expect(setters.setSelectedInquiryItems).toHaveBeenCalledWith(['q1']));
  expect(setters.setSelectedPersonalItems).toHaveBeenCalledWith([]);
  expect(vi.mocked(toast.info).mock.calls.map(call => call[0])).toEqual([
    "1 saved personal information item is no longer on this client's file and was left out.",
    "2 saved inquiries are no longer on this client's file and were left out.",
  ]);
});
