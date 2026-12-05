export interface NextActionFacts {
  clientId: string;
  agreementUnsigned: boolean;
  openDocumentRequests: number;
  rejectedDocuments: number;
  reimportDue: boolean;
  deletionChargesNeedingReview: number;
  draftRoundInvoices: number;
}

export function deriveNextAction(facts: NextActionFacts): { label: string; href: string } | null {
  const base = `/workspace/clients/${facts.clientId}`;
  const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
  if (facts.agreementUnsigned) return { label: 'Waiting on signed agreement', href: `${base}/overview` };
  if (facts.openDocumentRequests > 0) return { label: `Waiting on ${plural(facts.openDocumentRequests, 'document')}`, href: `${base}/documents` };
  if (facts.rejectedDocuments > 0) return { label: `${plural(facts.rejectedDocuments, 'document')} ${facts.rejectedDocuments === 1 ? 'needs' : 'need'} a new upload`, href: `${base}/documents` };
  if (facts.reimportDue) return { label: 'New credit report due', href: `${base}/reports` };
  if (facts.deletionChargesNeedingReview > 0) return { label: `${plural(facts.deletionChargesNeedingReview, 'deletion')} to review`, href: `${base}/billing` };
  if (facts.draftRoundInvoices > 0) return { label: 'Round invoice ready to issue', href: `${base}/billing` };
  return null;
}
