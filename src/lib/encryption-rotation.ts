import { SNAPSHOT_SENSITIVE_NUMERIC_FIELDS, SNAPSHOT_SENSITIVE_STRING_FIELDS } from '@/lib/db-encryption';

export const ENCRYPTION_ROTATION_TABLES = [
  'clients',
  'credit_accounts',
  'negative_items',
  'disputes',
  'dispute_letter_revisions',
  'item_corrections',
  'finding_reviews',
  'bureau_discrepancies',
  'inquiry_disputes',
  'bank_authorizations',
  'system_settings',
  'consumer_profiles',
  'personal_info_disputes',
  'public_records',
  'deletion_charges',
  'creditor_addresses',
  'dispute_outcomes',
  'audit_reports',
] as const;

export type EncryptionRotationTable = (typeof ENCRYPTION_ROTATION_TABLES)[number];
export type EncryptionRotationStatus = 'running' | 'failed' | 'completed';
export type EncryptionRotationFailureClass = 'decryption_failed' | 'rotation_failed';

export type EncryptionRotationRun = {
  id: string;
  activeKeyId: string;
  status: EncryptionRotationStatus;
  currentTable: EncryptionRotationTable | null;
  checkpointId: string | null;
  scannedCount: number;
  rotatedCount: number;
  failureClass: EncryptionRotationFailureClass | null;
};

export type EncryptionRotationRow = {
  id: string;
  values: Record<string, string | null>;
};

export type EncryptionRotationCommit = {
  runId: string;
  table: EncryptionRotationTable;
  rowId: string;
  /** The re-encrypted columns, empty when the row needed no change. */
  values: Record<string, string>;
  /** What those columns held when they were read (null for previously NULL columns such as finding_text_hash). */
  expected: Record<string, string | null>;
  scannedCount: number;
  rotatedCount: number;
};

export type EncryptionRotationRepository = {
  findRun(runId: string): Promise<EncryptionRotationRun | null>;
  createRun(run: EncryptionRotationRun): Promise<void>;
  fetchRows(input: {
    table: EncryptionRotationTable;
    afterId: string | null;
    limit: number;
  }): Promise<EncryptionRotationRow[]>;
  /** The row as it stands now, or null when it is gone. */
  fetchRow(input: { table: EncryptionRotationTable; rowId: string }): Promise<EncryptionRotationRow | null>;
  /** Writes the row and the checkpoint together. 'conflict' means the row changed since it was read: nothing was written. */
  commitRow(input: EncryptionRotationCommit): Promise<'committed' | 'conflict'>;
  advanceTable(input: {
    runId: string;
    nextTable: EncryptionRotationTable | null;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void>;
  failRun(input: {
    runId: string;
    failureClass: EncryptionRotationFailureClass;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void>;
  completeRun(input: {
    runId: string;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void>;
};

export type EncryptionRotationCryptography = {
  activeKeyId: string;
  encrypt(value: string): string;
  decrypt(value: string): string;
  isCiphertext(value: string): boolean;
  /** Computes the keyed blind index for `finding_reviews.finding_text` under the active key. */
  hashFindingText?(value: string): string;
};

export type EncryptionRotationResult = {
  runId: string;
  status: EncryptionRotationStatus;
  scannedCount: number;
  rotatedCount: number;
  failureClass: EncryptionRotationFailureClass | null;
};

type RotationInput = {
  repository: EncryptionRotationRepository;
  cryptography: EncryptionRotationCryptography;
  execute: boolean;
  runId?: string;
  resumeRunId?: string;
  batchSize?: number;
};

const DEFAULT_BATCH_SIZE = 100;
/** How often one row is read again after an edit got in first, before the run stops where it can be resumed. */
const MAX_ROW_ATTEMPTS = 5;
const LEGACY_CBC_PREFIX_PATTERN = /^[a-f0-9]{32}:/i;
const V2_CANDIDATE_PATTERN = /^v2:[a-f0-9]{24}:/i;
const V3_CANDIDATE_PATTERN = /^v3:[A-Za-z0-9_-]{1,64}:[a-f0-9]{24}:/i;

export async function runEncryptionRotation(input: RotationInput): Promise<EncryptionRotationResult> {
  validateRotationInput(input);

  const runId = input.resumeRunId ?? input.runId ?? 'dry-run';
  const existingRun = input.resumeRunId ? await input.repository.findRun(input.resumeRunId) : null;

  if (input.resumeRunId) {
    validateResumeRun(existingRun, input.cryptography.activeKeyId);
  }

  const startingRun = existingRun ?? createRun(runId, input.cryptography.activeKeyId);

  if (input.execute && !existingRun) {
    await input.repository.createRun(startingRun);
  }

  let scannedCount = startingRun.scannedCount;
  let rotatedCount = startingRun.rotatedCount;
  const startingTable = startingRun.currentTable ?? ENCRYPTION_ROTATION_TABLES[0];
  const startingIndex = ENCRYPTION_ROTATION_TABLES.indexOf(startingTable);

  for (let index = startingIndex; index < ENCRYPTION_ROTATION_TABLES.length; index += 1) {
    const table = ENCRYPTION_ROTATION_TABLES[index];
    let checkpointId = table === startingTable ? startingRun.checkpointId : null;

    while (true) {
      const rows = await input.repository.fetchRows({
        table,
        afterId: checkpointId,
        limit: input.batchSize ?? DEFAULT_BATCH_SIZE,
      });

      if (rows.length === 0) break;

      for (const row of rows) {
        const outcome = await rotateStoredRow({ ...input, runId, table, row, scannedCount, rotatedCount });

        if (outcome.failureClass) {
          if (input.execute) {
            await input.repository.failRun({ runId, failureClass: outcome.failureClass, scannedCount, rotatedCount });
          }
          return { runId, status: 'failed', scannedCount, rotatedCount, failureClass: outcome.failureClass };
        }

        scannedCount += 1;
        if (outcome.rotated) rotatedCount += 1;
        checkpointId = row.id;
      }
    }

    const nextTable = ENCRYPTION_ROTATION_TABLES[index + 1] ?? null;
    if (input.execute && nextTable !== null) {
      await input.repository.advanceTable({
        runId,
        nextTable,
        scannedCount,
        rotatedCount,
      });
    }
  }

  const result: EncryptionRotationResult = {
    runId,
    status: 'completed',
    scannedCount,
    rotatedCount,
    failureClass: null,
  };

  if (input.execute) {
    await input.repository.completeRun(result);
  }

  return result;
}

/** Rotates one row, reading it again when an edit was saved between the read and the write, so the edit is never lost. */
async function rotateStoredRow(input: {
  repository: EncryptionRotationRepository;
  cryptography: EncryptionRotationCryptography;
  execute: boolean;
  runId: string;
  table: EncryptionRotationTable;
  row: EncryptionRotationRow;
  scannedCount: number;
  rotatedCount: number;
}): Promise<{ rotated: boolean; failureClass?: EncryptionRotationFailureClass }> {
  const { repository, table } = input;
  let row: EncryptionRotationRow | null = input.row;

  for (let attempt = 0; attempt < MAX_ROW_ATTEMPTS; attempt += 1) {
    let values: Record<string, string> = {};
    try {
      // A row deleted meanwhile has nothing to rotate; the checkpoint still moves past it.
      if (row) values = rotateRow({ table, row, cryptography: input.cryptography });
    } catch {
      return { rotated: false, failureClass: 'decryption_failed' };
    }

    const rotated = Object.keys(values).length > 0;
    if (!input.execute) return { rotated };

    const read = row?.values ?? {};
    const commit = await repository.commitRow({
      runId: input.runId,
      table,
      rowId: input.row.id,
      values,
      expected: Object.fromEntries(Object.keys(values).map((field) => [field, read[field] ?? null])),
      scannedCount: input.scannedCount + 1,
      rotatedCount: input.rotatedCount + (rotated ? 1 : 0),
    });
    if (commit === 'committed') return { rotated };

    row = await repository.fetchRow({ table, rowId: input.row.id });
  }

  return { rotated: false, failureClass: 'rotation_failed' };
}

export function formatEncryptionRotationSummary(result: EncryptionRotationResult): string {
  const failure = result.failureClass ? `; failure=${result.failureClass}` : '';
  return `Encryption rotation run ${result.runId}: ${result.status}; scanned=${result.scannedCount}; rotated=${result.rotatedCount}${failure}`;
}

function createRun(id: string, activeKeyId: string): EncryptionRotationRun {
  return {
    id,
    activeKeyId,
    status: 'running',
    currentTable: ENCRYPTION_ROTATION_TABLES[0],
    checkpointId: null,
    scannedCount: 0,
    rotatedCount: 0,
    failureClass: null,
  };
}

function validateRotationInput(input: RotationInput): void {
  if (!Number.isInteger(input.batchSize ?? DEFAULT_BATCH_SIZE) || (input.batchSize ?? DEFAULT_BATCH_SIZE) < 1) {
    throw new Error('Rotation batch size must be a positive integer');
  }

  if (input.runId && input.resumeRunId) {
    throw new Error('Choose either a new run ID or a resume run ID');
  }

  if (input.execute && !input.runId && !input.resumeRunId) {
    throw new Error('An execute rotation requires a run ID');
  }

  if (!input.execute && (input.runId || input.resumeRunId)) {
    throw new Error('Run IDs are only accepted with execute rotation');
  }
}

function validateResumeRun(
  run: EncryptionRotationRun | null,
  activeKeyId: string,
): asserts run is EncryptionRotationRun {
  if (!run) throw new Error('Encryption rotation run was not found');
  if (run.activeKeyId !== activeKeyId) throw new Error('Encryption rotation active key does not match the saved run');
  if (run.status === 'completed') throw new Error('Completed encryption rotation runs cannot be resumed');
}

function rotateRow(input: {
  table: EncryptionRotationTable;
  row: EncryptionRotationRow;
  cryptography: EncryptionRotationCryptography;
}): Record<string, string> {
  const updatedValues: Record<string, string> = {};

  if (input.table === 'finding_reviews') {
    const rawText = input.row.values.findingText;
    const rawHash = input.row.values.findingTextHash ?? null;
    if (rawText !== null && rawText !== undefined && rawText !== '') {
      const plaintext = shouldDecrypt(rawText, input.cryptography)
        ? input.cryptography.decrypt(rawText)
        : rawText;
      if (!isActiveCiphertext(rawText, input.cryptography)) {
        updatedValues.findingText = input.cryptography.encrypt(plaintext);
      }
      if (input.cryptography.hashFindingText) {
        const expectedHash = input.cryptography.hashFindingText(plaintext);
        if (rawHash !== expectedHash) {
          updatedValues.findingTextHash = expectedHash;
        }
      }
    }
    return updatedValues;
  }

  for (const [field, value] of Object.entries(input.row.values)) {
    if (value === null || value === '') continue;
    if (field === 'letterContextSnapshot') {
      const rotated = rotateLetterContextSnapshot(value, input.cryptography);
      if (rotated !== value) updatedValues[field] = rotated;
      continue;
    }
    if (isActiveCiphertext(value, input.cryptography)) continue;

    const plaintext = shouldDecrypt(value, input.cryptography)
      ? input.cryptography.decrypt(value)
      : value;
    updatedValues[field] = input.cryptography.encrypt(plaintext);
  }

  return updatedValues;
}

function rotateLetterContextSnapshot(value: string, cryptography: EncryptionRotationCryptography): string {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return value; }
  if (!parsed || typeof parsed !== 'object') return value;
  const root = parsed as { bureauTemplateFacts?: unknown; items?: unknown };
  let changed = false;
  const rotateString = (raw: unknown): unknown => {
    if (typeof raw !== 'string' || raw.length === 0 || isActiveCiphertext(raw, cryptography)) return raw;
    const plaintext = shouldDecrypt(raw, cryptography) ? cryptography.decrypt(raw) : raw;
    changed = true;
    return cryptography.encrypt(plaintext);
  };
  const rotateNumericOrString = (raw: unknown): unknown => {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      changed = true;
      return cryptography.encrypt(String(raw));
    }
    return rotateString(raw);
  };
  if (typeof root.bureauTemplateFacts === 'string' && root.bureauTemplateFacts.length > 0) {
    root.bureauTemplateFacts = rotateString(root.bureauTemplateFacts);
  }
  if (Array.isArray(root.items)) {
    for (const item of root.items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.bureauTemplateFacts === 'string' && entry.bureauTemplateFacts.length > 0) {
        entry.bureauTemplateFacts = rotateString(entry.bureauTemplateFacts);
      }
      for (const field of SNAPSHOT_SENSITIVE_STRING_FIELDS) {
        if (field in entry) entry[field] = rotateString(entry[field]);
      }
      for (const field of SNAPSHOT_SENSITIVE_NUMERIC_FIELDS) {
        if (field in entry) entry[field] = rotateNumericOrString(entry[field]);
      }
    }
  }
  return changed ? JSON.stringify(parsed) : value;
}

function isActiveCiphertext(value: string, cryptography: EncryptionRotationCryptography): boolean {
  return value.startsWith(`v3:${cryptography.activeKeyId}:`) && cryptography.isCiphertext(value);
}

function shouldDecrypt(value: string, cryptography: EncryptionRotationCryptography): boolean {
  return cryptography.isCiphertext(value)
    || V2_CANDIDATE_PATTERN.test(value)
    || V3_CANDIDATE_PATTERN.test(value)
    || LEGACY_CBC_PREFIX_PATTERN.test(value);
}
