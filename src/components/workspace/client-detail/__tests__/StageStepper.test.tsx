import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StageStepper } from '@/components/workspace/client-detail/StageStepper';

describe('StageStepper', () => {
  it('marks earlier groups complete, the current group current, and shows the caption', () => {
    render(<StageStepper stage="cancellation_window" round={null} />);
    const steps = screen.getAllByRole('listitem');
    expect(steps).toHaveLength(6);
    expect(steps[0]).toHaveTextContent('Lead');
    expect(steps[0]).toHaveTextContent('Done');
    expect(steps[2]).toHaveAttribute('aria-current', 'step');
    expect(steps[2]).toHaveTextContent('Cancellation window');
    expect(steps[3]).not.toHaveTextContent('Done');
  });

  it('shows the round inside Active', () => {
    render(<StageStepper stage="awaiting_response" round={2} />);
    expect(screen.getAllByRole('listitem')[4]).toHaveTextContent('Round 2');
  });

  it('renders an empty state without an engagement', () => {
    render(<StageStepper stage={null} round={null} />);
    expect(screen.getByText('No active engagement')).toBeInTheDocument();
  });
});
