import { readFileSync } from 'node:fs';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PortalHeader from '@/components/portal/PortalHeader';

describe('client approval is never implied', () => {
  it('is not mentioned in the portal header', () => {
    render(<PortalHeader userName="Sam" />);
    expect(document.body.textContent).not.toMatch(/approv/i);
  });

  it.each(['src/app/page.tsx', 'CONTEXT.md'])('is not claimed in %s', (path) => {
    expect(readFileSync(path, 'utf8')).not.toMatch(/letter approvals?\b|, client approval,/i);
  });
});
