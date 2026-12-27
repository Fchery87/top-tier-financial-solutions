import { lintGeneratedLetter, type LetterLintContext, type LetterLintFinding } from '@/lib/letter-lint';
import { quotedBureauWords } from '@/lib/bureau-letter-templates';
import { classifyCiphertextValue } from '@/lib/encryption';
import { DECRYPTION_FAILED, decryptDisputeData, decryptSnapshotItem, readableCreditorName, readableDecryptedValue } from '@/lib/db-encryption';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The bureau's reason a frivolous reply quotes, from the facts stored with the item. */
function quotedReason(item: Record<string, unknown>): string[] {
  if (typeof item.bureauTemplateFacts !== 'string') return [];
  try {
    const facts: unknown = JSON.parse(String(decryptDisputeData({ disputedFields: item.bureauTemplateFacts }).disputedFields));
    return isRecord(facts) && typeof facts.frivolousReason === 'string' ? [quotedBureauWords(facts.frivolousReason)] : [];
  } catch {
    return [];
  }
}

function parseSnapshot(value: string | null | undefined): LetterLintContext | null {
  if (!value) return null;

  try {
    const candidate: unknown = JSON.parse(value);
    if (!isRecord(candidate) || !Array.isArray(candidate.reasonCodes) || !Array.isArray(candidate.items)) return null;
    if (!candidate.reasonCodes.every((code): code is string => typeof code === 'string')) return null;

    const items = candidate.items.filter(isRecord).map((rawItem) => decryptSnapshotItem(rawItem)).filter((item) => {
      const values = [item.creditorName, item.originalCreditor, item.accountNumber, item.bureau];
      return values.every((itemValue) => itemValue === undefined || itemValue === null || typeof itemValue === 'string')
        && (item.amount === undefined || item.amount === null || typeof item.amount === 'number');
    }).map((item) => ({
      creditorName: typeof item.creditorName === 'string' ? item.creditorName : undefined,
      originalCreditor: typeof item.originalCreditor === 'string' ? item.originalCreditor : undefined,
      accountNumber: typeof item.accountNumber === 'string' ? item.accountNumber : undefined,
      bureau: typeof item.bureau === 'string' ? item.bureau : undefined,
      amount: typeof item.amount === 'number' ? item.amount : undefined,
    }));

    if (items.length !== candidate.items.length) return null;
    if (candidate.identityTheftFlag !== undefined && typeof candidate.identityTheftFlag !== 'boolean') return null;

    const quoted = candidate.items.filter(isRecord).flatMap(quotedReason);

    return {
      reasonCodes: candidate.reasonCodes,
      items,
      ...(quoted.length > 0 ? { quoted } : {}),
      identityTheftFlag: candidate.identityTheftFlag === true,
    };
  } catch {
    return null;
  }
}

export function buildLetterLintContextForDispute(input: {
  reasonCodes: string[];
  /** `disputes.creditor_name` exactly as stored (encrypted, or legacy plaintext). */
  storedCreditorName?: string | null;
  /** A creditor name from the dispute's item, used when the stored one is absent or unreadable. */
  creditorName?: string | null;
  originalCreditor?: string | null;
  accountNumber?: string | null;
  bureau?: string | null;
  identityTheftFlag?: boolean;
  letterContextSnapshot?: string | null;
  /** `disputes.escalation_path`: who the letter was drafted to. */
  escalationPath?: string | null;
  /** `disputes.methodology` and `disputes.dispute_type`: which strategy the letter follows. */
  methodology?: string | null;
  disputeType?: string | null;
}): LetterLintContext {
  const storedName = readableCreditorName(input.storedCreditorName);
  const decryptedInputAccount = input.accountNumber
    ? (decryptDisputeData({ accountNumber: input.accountNumber }).accountNumber as string | null)
    : input.accountNumber;
  const follows = (strategy: string) => [input.methodology, input.disputeType].includes(strategy);
  const recipientRules = {
    ...(['creditor', 'collector', 'furnisher'].includes(input.escalationPath ?? '')
      ? { nonBureau: true, ...(follows('debt_validation') ? { debtValidation: true } : {}), ...(follows('goodwill') ? { goodwill: true } : {}) }
      : {}),
  };
  // Fails closed: with an unreadable creditor and no other one, the lint's allowlist would be empty and check nothing.
  // The decryption placeholder in a snapshot or item name is such an unreadable creditor, never a creditor to match.
  const checked = (context: LetterLintContext): LetterLintContext => {
    let placeholder = false;
    const readable = (value: string | undefined) => {
      if (value?.trim() === DECRYPTION_FAILED) placeholder = true;
      return readableDecryptedValue(value) ?? undefined;
    };
    // The dispute's own number stands in for an unreadable one only when the letter covers a single item.
    const storedAccount = context.items.length === 1 ? readableDecryptedValue(decryptedInputAccount) ?? undefined : undefined;
    let accountUnverifiable = false;
    const account = (value: string | undefined) => {
      if (value?.trim() !== DECRYPTION_FAILED) return value;
      if (!storedAccount) accountUnverifiable = true;
      return storedAccount;
    };
    const items = context.items.map((item) => ({
      ...item,
      creditorName: readable(item.creditorName),
      originalCreditor: readable(item.originalCreditor),
      accountNumber: account(item.accountNumber),
    }));
    const accountRules = accountUnverifiable ? { accountUnverifiable: true } : {};
    const unreadable = placeholder || Boolean(input.storedCreditorName && !storedName);
    return unreadable && !items.some((item) => item.creditorName || item.originalCreditor)
      ? { ...context, items, ...recipientRules, ...accountRules, creditorUnverifiable: true }
      : { ...context, items, ...recipientRules, ...accountRules };
  };

  const snapshot = parseSnapshot(input.letterContextSnapshot);
  if (snapshot) {
    // A snapshot with no readable creditor takes the stored name, when that one can be read.
    const named = snapshot.items.some((item) => readableDecryptedValue(item.creditorName) || readableDecryptedValue(item.originalCreditor));
    if (named || !storedName) return checked(snapshot);
    const [first, ...rest] = snapshot.items;
    return checked({ ...snapshot, items: [{ ...first, creditorName: storedName }, ...rest] });
  }

  return checked({
    reasonCodes: input.reasonCodes,
    items: [{
      creditorName: storedName || input.creditorName || undefined,
      originalCreditor: input.originalCreditor || undefined,
      accountNumber: decryptedInputAccount || undefined,
      bureau: input.bureau || undefined,
    }],
    identityTheftFlag: input.identityTheftFlag ?? input.reasonCodes.includes('identity_theft'),
  });
}

/**
 * The check on a letter staff supply, shared by every route that stores one: a block refuses it, and a warning must be
 * acknowledged first.
 */
export function checkSuppliedLetter(
  content: string,
  input: Parameters<typeof buildLetterLintContextForDispute>[0],
  acknowledgeWarnings: boolean,
): { kind: 'blocked' | 'warnings' | 'accepted'; findings: LetterLintFinding[]; warningsAcknowledged: boolean } {
  // Stored letters are encrypted once, so text shaped like a stored envelope would be saved as is and never open again.
  if (classifyCiphertextValue(content) !== 'plain') {
    return {
      kind: 'blocked',
      findings: [{ code: 'encrypted_text', severity: 'block', message: 'This is encrypted text, not a letter. Enter the letter itself.' }],
      warningsAcknowledged: false,
    };
  }
  const lint = lintGeneratedLetter(content, buildLetterLintContextForDispute(input));
  const warnings = lint.findings.filter((finding) => finding.severity === 'warn');
  if (lint.blocked) return { kind: 'blocked', findings: lint.findings, warningsAcknowledged: false };
  if (warnings.length > 0 && !acknowledgeWarnings) return { kind: 'warnings', findings: warnings, warningsAcknowledged: false };
  return { kind: 'accepted', findings: lint.findings, warningsAcknowledged: warnings.length > 0 };
}
