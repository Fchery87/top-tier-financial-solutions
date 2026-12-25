'use client';

import * as React from 'react';
import { Check, Loader2, Sparkles, FileText, Paperclip, Upload } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { toast } from 'sonner';
import { useWizardContext } from './WizardContext';
import { EvidenceDocumentPicker } from './EvidenceDocumentPicker';
import { HighRiskConfirmationPanel } from './HighRiskConfirmationPanel';
import { StaffFactsFields } from './StaffFactsFields';
import { businessDate } from '@/lib/letter-rendering/letter-dates';
import { dunningWindowNotice, isCompleteRecipientAddress } from '@/lib/non-bureau-dispute';
import { maySameCompany, normalizeCreditorName } from '@/lib/creditor-name';
import { companyRecipientForItem, isCompanyRecipient, selectedForStrategy, strategyFits, unsuitedItems } from './services/strategyFit';
import { BUREAUS, PRESET_DISPUTE_INSTRUCTIONS, SECONDARY_BUREAUS, type RecipientAddress } from './types';
import { needsStaffReason } from './services/buildLetterGenerationPayload';
import { getInstructionReasonCode } from './hooks/useItemDisputeInstructions';

interface CfpbEligibilityPreview {
  eligible: boolean;
  reason: string;
  eligibleAt: string | null;
  message: string;
}

const ROUND_OPTIONS = [
  { key: 'bureau-1', round: 1, target: 'bureau', label: 'Round 1 - Bureau Dispute', desc: 'Initial dispute sent to the credit bureaus' },
  { key: 'bureau-2', round: 2, target: 'bureau', label: 'Round 2 - Method of Verification', desc: 'Ask the bureau how it verified an item it reported as Verified' },
  { key: 'bureau-3', round: 3, target: 'bureau', label: 'Round 3 - New-Evidence Bureau Dispute', desc: 'Dispute again with the bureau, only with information no earlier letter cited' },
  { key: 'cfpb-3', round: 3, target: 'cfpb', label: 'Regulator Complaint (CFPB)', desc: 'Complaint packet when a Verified item has no new information' },
  { key: 'company', round: 1, target: 'creditor', label: 'Letter to a Creditor or Collector', desc: 'Manual letter to the company, not the bureau. The strategy below decides what it asks for' },
] as const;

/** What each creditor or collector letter asks for, shown under the recipient rows. */
const COMPANY_ADVISORIES: Record<string, string> = {
  debt_validation: 'Debt validation request to the collector under FDCPA 15 U.S.C. § 1692g. It asks the collector to validate the debt and the authority to collect it.',
  goodwill: 'Goodwill request to the creditor. It asks for a voluntary adjustment, which the creditor may refuse.',
  pay_for_delete: 'Proposal to the collector. It asks for a written agreement to request deletion after a cleared payment, and promises no payment.',
  cease_desist: 'Notice to the collector to stop further communications except where the law permits.',
  direct_dispute: 'Courtesy letter to the furnisher. It asks the furnisher to review its reporting and does not claim a duty to investigate.',
};

export function StepConfigure() {
  const ctx = useWizardContext();
  const {
    selectedClient,
    selectedBureaus, disputeRound, setDisputeRound, targetRecipient, setTargetRecipient, priorDisputeId, setPriorDisputeId,
    dunningNoticeDate, setDunningNoticeDate,
    staffFacts, setStaffFacts, historyQuestions, staffFactTargets,
    selectedMethodology, setSelectedMethodology, recommendedMethodology,
    methodologies, loadingMethodologies, methodologiesFailed, fetchMethodologies,
    negativeItems, personalInfoItems, inquiryItems,
    generationMethod, setGenerationMethod, combineItemsPerBureau, setCombineItemsPerBureau,
    requestManualReview, setRequestManualReview,
    handleToggleBureau,
    selectedItems, selectedPersonalItems, selectedInquiryItems,
    evidenceDocuments, selectedEvidenceIds, setSelectedEvidenceIds,
    loadingEvidence,
    setShowEvidenceUploadModal,
    highRiskClaims, requestingConfirmationKey, requestClientConfirmation, refreshClientConfirmation,
    creditReports, selectedReportId, setSelectedReportId,
    discrepancySummary, loadingDiscrepancies,
    renderValidationMessages,
    getInstructionText,
    itemDisputeInstructions, updateItemInstruction, updateItemCustomReasonCode,
  } = ctx;

  const today = businessDate();
  const futureNotice = Boolean(dunningNoticeDate) && dunningNoticeDate > today;
  const windowNotice = dunningWindowNotice(dunningNoticeDate);
  // Only template letters carry what staff typed for an item.
  const unusedInstructions = generationMethod === 'ai' && selectedItems.some(id => getInstructionText(id));
  // A template prints the reason staff chose, so an account without one is asked for here.
  const missingReasons = generationMethod === 'template' ? negativeItems.filter(item => {
    if (!selectedItems.includes(item.id)) return false;
    if (!needsStaffReason({ generationMethod, effectiveSummary: null, selectedMethodology, strategies: methodologies, targetRecipient, disputeRound }, item)) return false;
    const instruction = itemDisputeInstructions.get(item.id);
    const blank = instruction?.instructionType === 'custom' && !instruction.customText?.trim();
    return blank || !getInstructionReasonCode(instruction);
  }) : [];
  // A typed instruction is kept: only its reason code is missing.
  const chooseReason = (itemId: string, code: string) => {
    const instruction = itemDisputeInstructions.get(itemId);
    if (instruction?.instructionType === 'custom' && instruction.customText?.trim()) updateItemCustomReasonCode(itemId, code);
    else updateItemInstruction(itemId, 'preset', code);
  };
  const totalSelected = selectedItems.length + selectedPersonalItems.length + selectedInquiryItems.length;
  const selectedCfpbItemIds = React.useMemo(
    () => [...selectedItems, ...selectedPersonalItems, ...selectedInquiryItems],
    [selectedInquiryItems, selectedItems, selectedPersonalItems],
  );
  const [cfpbEligibility, setCfpbEligibility] = React.useState<CfpbEligibilityPreview | null>(null);
  const [loadingCfpbEligibility, setLoadingCfpbEligibility] = React.useState(false);
  const [recipientAddresses, setRecipientAddresses] = React.useState<RecipientAddress[]>([]);
  const [showNewRecipient, setShowNewRecipient] = React.useState(false);
  const [newRecipient, setNewRecipient] = React.useState<RecipientAddress>({ normalizedName: '', entityType: 'furnisher', street: '', city: '', state: '', zip: '' });

  React.useEffect(() => {
    if (targetRecipient === 'bureau' || targetRecipient === 'cfpb') return;
    void fetch('/api/workspace/creditor-addresses')
      .then(response => response.ok ? response.json() : Promise.reject(new Error('Unable to load addresses')))
      .then(data => setRecipientAddresses(Array.isArray(data.addresses) ? data.addresses : []))
      .catch(() => { setRecipientAddresses([]); toast.error('Unable to load creditor addresses'); });
  }, [targetRecipient]);

  // The server sends a company letter with no company strategy as a courtesy direct dispute.
  const advisoryKey = Object.hasOwn(COMPANY_ADVISORIES, selectedMethodology) ? selectedMethodology : 'direct_dispute';
  const recipientEntityType = targetRecipient === 'collector' ? 'collector' : 'furnisher';

  const strategy = isCompanyRecipient(targetRecipient) ? methodologies.find(entry => entry.code === selectedMethodology) : undefined;
  const selected = selectedForStrategy({ negativeItems, selectedItems, personalInfoItems, selectedPersonalItems, inquiryItems, selectedInquiryItems });
  const unsuited = unsuitedItems(strategy, selected);
  // Each creditor's letter is addressed by its own entry, so its address is saved as that creditor's kind of company.
  const addressees = selected.flatMap(item => {
    const recipient = strategy && companyRecipientForItem(strategy, item.kind, item.itemType);
    return recipient ? [{ name: normalizeCreditorName(item.name), entityType: recipient === 'collector' ? 'collector' as const : 'furnisher' as const }] : [];
  });
  const listedEntityTypes: string[] = addressees.length > 0 ? addressees.map(entry => entry.entityType) : [recipientEntityType];
  const listedAddresses = recipientAddresses.filter(address => listedEntityTypes.includes(address.entityType));
  // A creditor with no address under its own name, but one under a name that looks like it. Staff decide; nothing is matched.
  const savedNames = [...new Set(recipientAddresses.map(address => normalizeCreditorName(address.normalizedName)))];
  const similarNames = [...new Set(selected.filter(item => item.kind === 'tradeline').map(item => item.name))].flatMap(creditor => {
    if (!creditor || savedNames.includes(normalizeCreditorName(creditor))) return [];
    return savedNames.filter(saved => maySameCompany(creditor, saved)).map(saved => ({ creditor, saved }));
  });

  async function createInlineRecipient(event: React.FormEvent) {
    event.preventDefault();
    const name = normalizeCreditorName(newRecipient.normalizedName);
    const matching = addressees.filter(entry => entry.name === name).map(entry => entry.entityType);
    const findSaved = (list: RecipientAddress[], entityType: string) =>
      list.find(address => address.entityType === entityType && normalizeCreditorName(address.normalizedName) === name);
    let known = recipientAddresses;
    const added: RecipientAddress[] = [];
    let existed = false;
    for (const entityType of new Set(matching.length > 0 ? matching : [recipientEntityType])) {
      let existing = findSaved(known, entityType);
      if (!existing) {
        const response = await fetch('/api/workspace/creditor-addresses', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...newRecipient, entityType }) });
        if (response.ok) { added.push((await response.json()).address); continue; }
        if (response.status !== 409) { toast.error('Enter a complete, valid recipient address'); return; }
        // Saved since the list was read, so the list is read again.
        const list = await fetch('/api/workspace/creditor-addresses');
        if (list.ok) {
          const data = await list.json();
          if (Array.isArray(data.addresses)) known = data.addresses;
          existing = findSaved(known, entityType);
        }
      }
      // A stored street that cannot be read leaves the address unusable until it is entered again.
      if (existing && !isCompleteRecipientAddress(existing)) {
        toast.error(`The saved address for ${name} is incomplete. Correct it in Settings > Creditor Addresses.`);
        return;
      }
      existed = true;
    }
    setRecipientAddresses([...known, ...added]);
    setShowNewRecipient(false);
    setNewRecipient({ normalizedName: '', entityType: 'furnisher', street: '', city: '', state: '', zip: '' });
    toast.success(existed ? `An address for ${name} is already saved. It will be used.` : 'Address saved');
  }

  React.useEffect(() => {
    if (targetRecipient !== 'cfpb') {
      setCfpbEligibility(null);
      setLoadingCfpbEligibility(false);
      return;
    }

    const disputeId = priorDisputeId.trim();
    if (!disputeId) {
      setCfpbEligibility(null);
      setLoadingCfpbEligibility(false);
      return;
    }

    if (!selectedClient?.id) {
      setCfpbEligibility({
        eligible: false,
        reason: 'client_required',
        eligibleAt: null,
        message: 'Select a client before the CRA predecessor can be matched for CFPB generation.',
      });
      setLoadingCfpbEligibility(false);
      return;
    }

    if (selectedCfpbItemIds.length !== 1) {
      setCfpbEligibility({
        eligible: false,
        reason: 'one_item_required',
        eligibleAt: null,
        message: 'Select exactly one dispute item so the CRA predecessor can be matched before CFPB generation.',
      });
      setLoadingCfpbEligibility(false);
      return;
    }

    const controller = new AbortController();
    setLoadingCfpbEligibility(true);
    setCfpbEligibility(null);
    const query = new URLSearchParams({
      clientId: selectedClient.id,
      negativeItemId: selectedCfpbItemIds[0],
    });

    void fetch(`/api/workspace/disputes/${encodeURIComponent(disputeId)}/cfpb-eligibility?${query.toString()}`, { signal: controller.signal })
      .then(async response => {
        const value: unknown = await response.json().catch(() => ({}));
        const preview = parseCfpbEligibilityPreview(value);
        if (!preview) {
          throw new Error('CFPB eligibility response was invalid');
        }
        setCfpbEligibility(preview);
      })
      .catch(error => {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setCfpbEligibility({
          eligible: false,
          reason: 'unavailable',
          eligibleAt: null,
          message: 'The prior CRA dispute could not be verified. Generation will be rechecked by the server.',
        });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingCfpbEligibility(false);
      });

    return () => controller.abort();
  }, [priorDisputeId, selectedCfpbItemIds, selectedClient?.id, targetRecipient]);

  React.useEffect(() => {
    if (targetRecipient === 'cfpb' && combineItemsPerBureau) setCombineItemsPerBureau(false);
  }, [combineItemsPerBureau, setCombineItemsPerBureau, targetRecipient]);

  return (
    <Card className="bg-card border border-border">
      <CardHeader>
        <CardTitle>
          Select Dispute Round & Target
          <span className="text-destructive ml-1">*</span>
          {selectedBureaus.length === 0 && (
            <span className="text-xs text-destructive ml-3 font-normal">(Select at least one bureau)</span>
          )}
        </CardTitle>
        <CardDescription>Configure the dispute round and recipients</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {renderValidationMessages()}

        <div className="space-y-3">
          <label htmlFor="report-scope" className="text-sm font-medium">Report Scope</label>
          {creditReports.length > 0 ? (
            <select
              id="report-scope"
              value={selectedReportId ?? ''}
              onChange={(e) => setSelectedReportId(e.target.value || null)}
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
            >
              {creditReports.map((report) => (
                <option key={report.id} value={report.id}>
                  {report.file_name}{report.bureau ? ` • ${report.bureau}` : ''}
                </option>
              ))}
            </select>
          ) : (
            <div className="p-3 rounded-lg bg-muted/40 border border-border/50 text-sm text-muted-foreground">
              No credit reports available for this client.
            </div>
          )}
        </div>

        {loadingDiscrepancies ? (
          <div className="p-3 rounded-lg bg-muted/40 border border-border/50 text-sm text-muted-foreground">Checking for bureau discrepancies...</div>
        ) : discrepancySummary?.highSeverity ? (
          <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/30 text-sm text-destructive">
            {discrepancySummary.highSeverity} high-severity discrepancies must be resolved before generating letters. Resolve them in the Discrepancies panel, then refresh.
          </div>
        ) : discrepancySummary ? (
          <div className="p-3 rounded-lg bg-success/10 border border-success/20 text-sm text-success">
            No blocking discrepancies detected. ({discrepancySummary.total} total open discrepancies)
          </div>
        ) : null}

        {targetRecipient === 'cfpb' ? (
          <div className="p-3 rounded-lg bg-secondary/10 border border-secondary/20 text-sm text-foreground space-y-3">
            <p>CFPB complaint packet selected. A prior CRA dispute for the same client and item must be submitted and either receive a response or reach its eligibility date before generation.</p>
            <Input aria-label="Prior CRA dispute ID" placeholder="Prior CRA dispute ID" value={priorDisputeId} onChange={event => setPriorDisputeId(event.target.value)} />
            {loadingCfpbEligibility && <p className="text-xs text-muted-foreground" aria-live="polite">Checking the prior CRA dispute eligibility…</p>}
            {!loadingCfpbEligibility && cfpbEligibility && (
              <div data-testid="cfpb-eligibility-preview" data-selected-item-count={selectedCfpbItemIds.length} data-selected-client-id={selectedClient?.id ?? ''} className={cfpbEligibility.eligible ? 'rounded-md bg-success/10 p-3 text-success' : 'rounded-md bg-warning/10 p-3 text-foreground'}>
                <p className="font-medium">{cfpbEligibility.eligible ? 'Eligible for CFPB escalation' : `Not eligible yet: ${formatCfpbReason(cfpbEligibility.reason)}`}</p>
                <p className="mt-1 text-xs">{cfpbEligibility.message}</p>
                {cfpbEligibility.eligibleAt && <p className="mt-1 text-xs">Eligible after {formatEligibilityDate(cfpbEligibility.eligibleAt)}.</p>}
              </div>
            )}
            <p className="text-xs text-muted-foreground">The server rechecks ownership, submission state, and the eligible date. CFPB packets are generated individually so each item has one attributable CRA predecessor.</p>
          </div>
        ) : targetRecipient !== 'bureau' ? (
          <div data-testid="direct-dispute-advisory" className="p-3 rounded-lg bg-secondary/10 border border-secondary/20 text-sm text-foreground">
            {COMPANY_ADVISORIES[advisoryKey]}
            {advisoryKey === 'direct_dispute' && (
              <p className="mt-2 text-xs text-muted-foreground">Under Regulation V, a furnisher may ignore a direct dispute that a credit repair organization prepared or supplied, so this letter creates no duty to investigate. A bureau dispute is the path that does.</p>
            )}
            <div className="mt-4 space-y-2">
              <p className="block text-sm font-medium">Recipient addresses on file</p>
              {listedAddresses.length > 0 && (
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {listedAddresses.map(address => <li key={`${address.normalizedName}-${address.street}`}>{address.normalizedName} — {address.city}, {address.state}</li>)}
                </ul>
              )}
              {similarNames.length > 0 && (
                <ul data-testid="similar-creditor-warning" role="status" className="space-y-1 text-xs text-foreground">
                  {similarNames.map(({ creditor, saved }) => <li key={`${creditor}-${saved}`}>“{creditor}” may be the same company as the saved “{saved}”. The saved address is not used for it. Check before you add another.</li>)}
                </ul>
              )}
              <p className="text-xs text-muted-foreground">Each letter is sent to the address saved for its own creditor. A creditor with no saved address is refused until you add one here.</p>
              <button type="button" className="text-xs text-secondary hover:underline" onClick={() => setShowNewRecipient(value => !value)}>{showNewRecipient ? 'Cancel' : 'Add address inline'}</button>
              {showNewRecipient && <form onSubmit={createInlineRecipient} className="grid gap-2 rounded-md border border-border p-3 md:grid-cols-2">
                <Input aria-label="Inline recipient name" placeholder="Recipient name" value={newRecipient.normalizedName} onChange={event => setNewRecipient({ ...newRecipient, normalizedName: event.target.value })} />
                <Input aria-label="Inline recipient street" placeholder="Street" value={newRecipient.street} onChange={event => setNewRecipient({ ...newRecipient, street: event.target.value })} />
                <Input aria-label="Inline recipient city" placeholder="City" value={newRecipient.city} onChange={event => setNewRecipient({ ...newRecipient, city: event.target.value })} />
                <Input aria-label="Inline recipient state" placeholder="State" value={newRecipient.state} onChange={event => setNewRecipient({ ...newRecipient, state: event.target.value.toUpperCase() })} />
                <Input aria-label="Inline recipient ZIP" placeholder="ZIP or ZIP+4" value={newRecipient.zip} onChange={event => setNewRecipient({ ...newRecipient, zip: event.target.value })} />
                <Button type="submit" variant="outline">Save and use address</Button>
              </form>}
            </div>
          </div>
        ) : null}

        {/* Round Selection */}
        <div className="space-y-3">
          <label className="text-sm font-medium">Dispute Round</label>
          <div className="space-y-2">
            {ROUND_OPTIONS.map(({ key, round, target, label, desc }) => {
              const selected = target === 'creditor'
                ? isCompanyRecipient(targetRecipient)
                : disputeRound === round && targetRecipient === target;
              return (
              <button type="button" key={key} aria-pressed={selected} className={`block w-full text-left p-4 rounded-lg border cursor-pointer transition-all ${selected ? 'border-secondary bg-secondary/10' : 'border-border hover:border-secondary/50'}`} onClick={() => { setDisputeRound(round); setTargetRecipient(target); }}>
                <span className="flex items-center gap-3">
                  <span className={`w-4 h-4 rounded-full border-2 ${selected ? 'border-secondary bg-secondary' : 'border-muted-foreground/30'}`} />
                  <span><span className="block font-medium">{label}</span><span className="block text-sm text-muted-foreground">{desc}</span></span>
                </span>
              </button>
              );
            })}
          </div>
        </div>

        {/* Methodology Selection */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium">Dispute Strategy</label>
            {recommendedMethodology && recommendedMethodology !== selectedMethodology && (
              <button onClick={() => setSelectedMethodology(recommendedMethodology)} className="text-xs text-secondary hover:underline">
                Use recommended: {methodologies.find(m => m.code === recommendedMethodology)?.name}
              </button>
            )}
          </div>
          {unsuited.notices.length > 0 && (
            <div data-testid="unsuited-items" role="status" className="rounded-md bg-warning/10 p-3 text-sm text-foreground">
              {unsuited.notices.map((notice, index) => <p key={index}>{notice}</p>)}
              {unsuited.noneSuit && <p className="mt-1 font-medium">No letter can be generated. Choose another strategy or other items.</p>}
            </div>
          )}
          {methodologiesFailed && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
              <span>The dispute strategies could not be loaded.</span>
              <Button variant="outline" size="sm" onClick={() => void fetchMethodologies()}>Retry</Button>
            </div>
          )}
          {loadingMethodologies ? (
            <div className="flex items-center justify-center py-4"><Loader2 className="w-5 h-5 animate-spin text-secondary" /></div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {methodologies.filter(m => strategyFits(m, targetRecipient, disputeRound)).map((methodology) => (
                <button type="button" key={methodology.code} aria-pressed={selectedMethodology === methodology.code} className={`block w-full text-left p-4 rounded-lg border cursor-pointer transition-all ${selectedMethodology === methodology.code ? 'border-secondary bg-secondary/10' : 'border-border hover:border-secondary/50'}`} onClick={() => setSelectedMethodology(methodology.code)}>
                  <span className="flex items-start gap-3">
                    <span className={`w-4 h-4 mt-0.5 rounded-full border-2 flex-shrink-0 ${selectedMethodology === methodology.code ? 'border-secondary bg-secondary' : 'border-muted-foreground/30'}`} />
                    <span className="block flex-1 min-w-0">
                      <span className="flex items-center gap-2">
                        <span className="font-medium">{methodology.name}</span>
                        {recommendedMethodology === methodology.code && <span className="text-xs px-1.5 py-0.5 rounded bg-success/15 text-success">Recommended</span>}
                      </span>
                      <span className="text-sm text-muted-foreground mt-1 line-clamp-2">{methodology.description}</span>
                      {methodology.bestFor.length > 0 && (
                        <span className="flex flex-wrap gap-1 mt-2">
                          {methodology.bestFor.slice(0, 2).map((use, i) => <span key={i} className="text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{use}</span>)}
                          {methodology.bestFor.length > 2 && <span className="text-xs text-muted-foreground">+{methodology.bestFor.length - 2} more</span>}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        {selectedMethodology === 'debt_validation' && targetRecipient !== 'cfpb' && selectedItems.length === 1 && (
          <div className="space-y-2">
            <label htmlFor="dunningNoticeDate" className="block text-sm font-medium">Collection notice date (optional)</label>
            <Input
              id="dunningNoticeDate"
              type="date"
              className="max-w-xs"
              max={today}
              value={dunningNoticeDate}
              aria-invalid={futureNotice}
              aria-describedby="dunningNoticeDate-help"
              onChange={event => setDunningNoticeDate(event.target.value)}
            />
            <p id="dunningNoticeDate-help" className="text-xs text-muted-foreground">The date on the collector&apos;s first notice to the client. It is recorded on the dispute. If more than 30 days have passed since this date, you see a warning here. It is for staff and is not printed in the letter.</p>
            {futureNotice && <p role="alert" className="text-sm text-destructive">The collection notice date cannot be in the future.</p>}
            {windowNotice && <p role="status" className="rounded-md bg-warning/10 p-3 text-sm text-foreground">{windowNotice} The 30-day validation window runs from the day the client received the notice, so confirm when that was.</p>}
          </div>
        )}

        {/* Manual review preference */}
        <div className="space-y-3 p-4 rounded-lg bg-secondary/10 border border-secondary/20">
          <div className="flex items-start gap-3">
            <input type="checkbox" id="requestManualReview" checked={requestManualReview} onChange={(e) => setRequestManualReview(e.target.checked)} className="mt-1 w-4 h-4 cursor-pointer" />
            <div className="flex-1">
              <label htmlFor="requestManualReview" className="text-sm font-medium cursor-pointer">Request Manual Review</label>
              <p className="text-xs text-muted-foreground mt-1">Adds a factual request for individualized investigation and written verification details where appropriate, without making unsupported demands about bureau processing systems.</p>
              <p className="text-xs text-secondary mt-2"><strong>Recommended for:</strong> Cases with evidence, identity theft claims, or complex disputed facts</p>
            </div>
          </div>
        </div>

        {/* Bureau Selection */}
        {targetRecipient === 'bureau' && (
          <div className="space-y-3">
            <label className="text-sm font-medium">Select Credit Bureaus</label>
            <div className="flex flex-wrap gap-3">
              {BUREAUS.map((bureau) => (
                <Button key={bureau.code} className="h-auto min-h-10 whitespace-normal" variant={selectedBureaus.includes(bureau.code) ? 'secondary' : 'outline'} onClick={() => handleToggleBureau(bureau.code)}>
                  {selectedBureaus.includes(bureau.code) && <Check className="w-4 h-4 mr-2" />}
                  {bureau.label}
                </Button>
              ))}
            </div>
            <label className="text-sm font-medium block pt-2">Secondary Agencies (optional)</label>
            <div className="flex flex-wrap gap-3">
              {SECONDARY_BUREAUS.map((bureau) => (
                <Button key={bureau.code} className="h-auto min-h-10 whitespace-normal" variant={selectedBureaus.includes(bureau.code) ? 'secondary' : 'outline'} onClick={() => handleToggleBureau(bureau.code)}>
                  {selectedBureaus.includes(bureau.code) && <Check className="w-4 h-4 mr-2" />}
                  {bureau.label}
                </Button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">Secondary consumer reporting agencies receive a letter covering all selected items. Useful after big-3 deletions so the data does not resurface from LexisNexis, Innovis, or banking-history agencies.</p>
          </div>
        )}

        <StaffFactsFields
          targets={staffFactTargets ?? []}
          drafts={staffFacts ?? {}}
          setDrafts={setStaffFacts}
          historyQuestions={historyQuestions ?? {}}
          withWrongField={generationMethod === 'template'}
        />

        {/* Generation Method */}
        <div className="space-y-3">
          <label className="text-sm font-medium">Letter Generation Method</label>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button variant={generationMethod === 'ai' ? 'secondary' : 'outline'} className="flex-1" onClick={() => setGenerationMethod('ai')}>
              <Sparkles className="w-4 h-4 mr-2" />AI-Generated (Unique)
            </Button>
            <Button variant={generationMethod === 'template' ? 'secondary' : 'outline'} className="flex-1" onClick={() => setGenerationMethod('template')}>
              <FileText className="w-4 h-4 mr-2" />Template-Based
            </Button>
          </div>
          {generationMethod === 'ai' && (
            <div className="p-3 rounded-lg bg-success/10 border border-success/20 text-sm">
              <div className="flex items-start gap-2">
                <Sparkles className="w-4 h-4 text-success mt-0.5 flex-shrink-0" />
                <div>
                  <p className="font-medium text-success">AI Analysis Mode</p>
                  <p className="text-muted-foreground mt-1">The AI will automatically analyze your selected items using Metro 2 compliance knowledge to:</p>
                  <ul className="text-muted-foreground mt-1 space-y-0.5 text-xs list-disc list-inside">
                    <li>Identify the best dispute methodology</li><li>Detect Metro 2 field violations</li><li>Select appropriate reason codes</li><li>Generate unique, FCRA-compliant letters</li>
                  </ul>
                </div>
              </div>
            </div>
          )}
          {generationMethod === 'template' && (targetRecipient === 'bureau' || targetRecipient === 'cfpb') && (
            <p className="text-sm text-muted-foreground">The dispute strategy does not change a template {targetRecipient === 'cfpb' ? 'complaint' : 'bureau letter'}.</p>
          )}
          {missingReasons.length > 0 && (
            <div className="space-y-3 rounded-lg border border-border p-3">
              {missingReasons.map(item => (
                <div key={item.id} className="space-y-1">
                  <label htmlFor={`configure-reason-${item.id}`} className="block text-sm font-medium">Dispute reason for {item.creditor_name}</label>
                  <select id={`configure-reason-${item.id}`} className="w-full p-2 rounded-md border border-border bg-background text-sm" value="" onChange={event => chooseReason(item.id, event.target.value)}>
                    <option value="">Select dispute reason...</option>
                    {PRESET_DISPUTE_INSTRUCTIONS.filter(preset => preset.code !== 'custom').map(preset => <option key={preset.code} value={preset.code}>{preset.label}</option>)}
                  </select>
                </div>
              ))}
            </div>
          )}
          {unusedInstructions && (
            <p role="status" className="rounded-md bg-warning/10 p-3 text-sm text-foreground">AI letters will not use the instructions typed for individual items. Choose Template-Based to include them.</p>
          )}
        </div>

        {/* Combined Letters Option */}
        {targetRecipient === 'bureau' && totalSelected > 1 && (
          <div className="space-y-3">
            <label className="text-sm font-medium">Letter Format</label>
            <div className="space-y-2">
              <button type="button" aria-pressed={combineItemsPerBureau} className={`block w-full text-left p-4 rounded-lg border cursor-pointer transition-all ${combineItemsPerBureau ? 'border-secondary bg-secondary/10' : 'border-border hover:border-secondary/50'}`} onClick={() => setCombineItemsPerBureau(true)}>
                <span className="flex items-center gap-3">
                  <span className={`w-4 h-4 rounded-full border-2 ${combineItemsPerBureau ? 'border-secondary bg-secondary' : 'border-muted-foreground/30'}`} />
                  <span><span className="block font-medium">Combined Letter per Bureau (Recommended)</span><span className="block text-sm text-muted-foreground">{totalSelected} items combined into {selectedBureaus.length} letter(s) - one per bureau</span></span>
                </span>
              </button>
              <button type="button" aria-pressed={!combineItemsPerBureau} className={`block w-full text-left p-4 rounded-lg border cursor-pointer transition-all ${!combineItemsPerBureau ? 'border-secondary bg-secondary/10' : 'border-border hover:border-secondary/50'}`} onClick={() => setCombineItemsPerBureau(false)}>
                <span className="flex items-center gap-3">
                  <span className={`w-4 h-4 rounded-full border-2 ${!combineItemsPerBureau ? 'border-secondary bg-secondary' : 'border-muted-foreground/30'}`} />
                  <span><span className="block font-medium">Individual Letter per Item</span><span className="block text-sm text-muted-foreground">{totalSelected * selectedBureaus.length} separate letters - one per item per bureau</span></span>
                </span>
              </button>
            </div>
          </div>
        )}

        {/* Evidence Picker */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium flex items-center gap-2"><Paperclip className="w-4 h-4" />Evidence Attachments (Enclosures)</label>
            <span className="text-xs text-muted-foreground">{selectedEvidenceIds.length} selected</span>
          </div>
          {loadingEvidence ? (
            <div className="flex items-center justify-center py-4"><Loader2 className="w-5 h-5 animate-spin text-secondary" /></div>
          ) : evidenceDocuments.length === 0 ? (
            <div className="p-3 rounded-lg bg-muted/50 text-center text-sm text-muted-foreground">
              <Paperclip className="w-8 h-8 mx-auto mb-2 opacity-50" /><p>No documents uploaded for this client.</p>
              <p className="text-xs mt-1">Standard enclosures (ID, proof of address) will be included automatically.</p>
            </div>
          ) : (
            <EvidenceDocumentPicker
              documents={evidenceDocuments}
              selectedIds={selectedEvidenceIds}
              onToggle={(documentId) => setSelectedEvidenceIds(prev => prev.includes(documentId) ? prev.filter(id => id !== documentId) : [...prev, documentId])}
            />
          )}

          <HighRiskConfirmationPanel
            claims={highRiskClaims}
            evidenceDocuments={evidenceDocuments}
            onRequestConfirmation={(claim, documentIds) => void requestClientConfirmation(claim, documentIds)}
            onRefresh={refreshClientConfirmation}
            requestingKey={requestingConfirmationKey}
          />

          <Button variant="outline" className="w-full" onClick={() => setShowEvidenceUploadModal(true)}>
            <Upload className="w-4 h-4 mr-2" />Upload Evidence Documents
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function parseCfpbEligibilityPreview(value: unknown): CfpbEligibilityPreview | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const eligible = candidate.eligible;
  const reason = candidate.reason;
  const eligibleAt = candidate.eligible_at;
  const message = candidate.message;
  if (typeof eligible !== 'boolean' || typeof reason !== 'string' || typeof message !== 'string') return null;
  if (eligibleAt !== null && typeof eligibleAt !== 'string') return null;
  return { eligible, reason, eligibleAt, message };
}

function formatCfpbReason(reason: string): string {
  return reason.replaceAll('_', ' ');
}

function formatEligibilityDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}
