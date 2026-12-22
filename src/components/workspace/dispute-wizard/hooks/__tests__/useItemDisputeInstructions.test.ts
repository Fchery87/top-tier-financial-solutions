import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { DISPUTE_REASON_CODES, WIZARD_REASON_PRESETS } from '@/lib/dispute-reason-codes';
import { useItemDisputeInstructions } from '../useItemDisputeInstructions';

describe('the text sent for an item instruction', () => {
  it('is nothing for a chosen preset, whose description only guides staff', () => {
    const { result } = renderHook(() => useItemDisputeInstructions());
    for (const preset of WIZARD_REASON_PRESETS.filter(entry => entry.code !== 'custom')) {
      act(() => result.current.updateItemInstruction('n-1', 'preset', preset.code));
      expect(result.current.getInstructionText('n-1')).toBe('');
      expect(result.current.getItemReasonCode('n-1')).toBe(preset.code);
    }
  });

  it('is nothing when the prefilled text is still a reason description', () => {
    const { result } = renderHook(() => useItemDisputeInstructions());
    act(() => result.current.updateItemInstruction('n-1', 'custom', DISPUTE_REASON_CODES[0].description));
    expect(result.current.getInstructionText('n-1')).toBe('');
  });

  it('is what staff typed', () => {
    const { result } = renderHook(() => useItemDisputeInstructions());
    act(() => result.current.updateItemInstruction('n-1', 'custom', 'Paid on March 3.'));
    expect(result.current.getInstructionText('n-1')).toBe('Paid on March 3.');
  });
});
