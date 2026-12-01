import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ProgressTab } from '@/components/workspace/ProgressTab';

const entry = (id: string, avg: number, recorded_at: string) => ({
  id, score_transunion: avg, score_experian: avg, score_equifax: avg, average_score: avg, recorded_at,
});

describe('ProgressTab score change', () => {
  it('is positive when the newest score is higher, with history oldest first', () => {
    render(<ProgressTab clientId="c1" creditReports={[]} disputes={[]}
      scoreHistory={[entry('a', 600, '2026-01-01T12:00:00Z'), entry('b', 640, '2026-03-01T12:00:00Z')]} />);
    expect(screen.getByText('+40')).toBeInTheDocument();
  });
  it('does not show a second score timeline', () => {
    render(<ProgressTab clientId="c1" creditReports={[]} disputes={[]}
      scoreHistory={[entry('a', 600, '2026-01-01T12:00:00Z'), entry('b', 640, '2026-03-01T12:00:00Z')]} />);
    expect(screen.queryByText('Score History')).toBeNull();
  });
});
