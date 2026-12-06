import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { NextRoundTray } from '@/components/workspace/client-detail/NextRoundTray';
import type { NextRoundSummary } from '@/lib/next-round';

const round = (counts: NextRoundSummary['counts']): NextRoundSummary => ({ cycleId: 'cy-1', cycleNumber: 3, counts, items: [] });

describe('NextRoundTray', () => {
  it('is hidden when the round has no items', () => {
    const { container } = render(<NextRoundTray clientId="c-1" round={round({ items: 0, letters: 0 })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('is hidden when there is no draft round', () => {
    const { container } = render(<NextRoundTray clientId="c-1" round={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the round, items and letters, and links to the wizard for the cycle', () => {
    render(<NextRoundTray clientId="c-1" round={round({ items: 2, letters: 2 })} />);
    const tray = screen.getByRole('region', { name: 'Next round' });
    expect(tray).toHaveTextContent('Round 3 · 2 items · 2 letters');
    expect(screen.getByRole('link', { name: 'Review and generate letters' }))
      .toHaveAttribute('href', '/workspace/disputes/wizard?client=c-1&cycle=cy-1');
  });

  it('uses singular words for one item and one letter', () => {
    render(<NextRoundTray clientId="c-1" round={round({ items: 1, letters: 1 })} />);
    expect(screen.getByRole('region', { name: 'Next round' })).toHaveTextContent('Round 3 · 1 item · 1 letter');
  });

  it('sticks to the bottom and fits a phone screen without a fixed width', () => {
    render(<NextRoundTray clientId="c-1" round={round({ items: 2, letters: 2 })} />);
    const tray = screen.getByRole('region', { name: 'Next round' });
    expect(tray).toHaveClass('sticky', 'bottom-0', 'max-w-full');
    expect(tray.className).not.toMatch(/\bw-\[|\bmin-w-\[|-mx-/);
    const link = screen.getByRole('link', { name: 'Review and generate letters' });
    // Full width (and wrapping) on phones; 44px tall.
    expect(link).toHaveClass('w-full', 'sm:w-auto', 'min-h-11');
  });
});
