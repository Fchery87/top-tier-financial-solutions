import { config } from 'dotenv';
import { eq } from 'drizzle-orm';

import { encryptionRotationRuns } from '../db/schema';
import { classifyCiphertextValue, computeFindingTextHash, decrypt, encrypt, getActiveEncryptionKeyId, isCiphertextValue } from '../src/lib/encryption';
import {
  ENCRYPTION_ROTATION_TABLES,
  formatEncryptionRotationSummary,
  runEncryptionRotation,
  type EncryptionRotationCommit,
  type EncryptionRotationFailureClass,
  type EncryptionRotationRepository,
  type EncryptionRotationRow,
  type EncryptionRotationRun,
  type EncryptionRotationTable,
} from '../src/lib/encryption-rotation';
import { fetchRotationRow, fetchRotationRows, updateRotationRow } from '../src/lib/encryption-rotation-store';

config({ path: '.env.local', quiet: true });
config({ path: '.env', quiet: true });

const DEFAULT_BATCH_SIZE = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type CommandOptions = {
  execute: boolean;
  runId?: string;
  resumeRunId?: string;
  batchSize: number;
};

class DrizzleEncryptionRotationRepository implements EncryptionRotationRepository {
  private dbPromise: Promise<typeof import('../db/client').db> | null = null;

  async findRun(runId: string): Promise<EncryptionRotationRun | null> {
    const db = await this.getDb();
    const row = (await db
      .select()
      .from(encryptionRotationRuns)
      .where(eq(encryptionRotationRuns.id, runId))
      .limit(1))[0];

    return row ? toRotationRun(row) : null;
  }

  async createRun(run: EncryptionRotationRun): Promise<void> {
    const db = await this.getDb();
    await db.insert(encryptionRotationRuns).values({
      id: run.id,
      activeKeyId: run.activeKeyId,
      status: run.status,
      currentTable: run.currentTable,
      checkpointId: run.checkpointId,
      scannedCount: run.scannedCount,
      rotatedCount: run.rotatedCount,
      failureClass: run.failureClass,
    });
  }

  async fetchRows(input: {
    table: EncryptionRotationTable;
    afterId: string | null;
    limit: number;
  }): Promise<EncryptionRotationRow[]> {
    return fetchRotationRows(await this.getDb(), input);
  }

  async fetchRow(input: { table: EncryptionRotationTable; rowId: string }): Promise<EncryptionRotationRow | null> {
    return fetchRotationRow(await this.getDb(), input);
  }

  async commitRow(input: EncryptionRotationCommit): Promise<'committed' | 'conflict'> {
    const db = await this.getDb();

    return db.transaction(async (transaction) => {
      if (Object.keys(input.values).length > 0 && !(await updateRotationRow(transaction, input))) return 'conflict';

      await transaction
        .update(encryptionRotationRuns)
        .set({
          status: 'running',
          currentTable: input.table,
          checkpointId: input.rowId,
          scannedCount: input.scannedCount,
          rotatedCount: input.rotatedCount,
          failureClass: null,
          updatedAt: new Date(),
        })
        .where(eq(encryptionRotationRuns.id, input.runId));
      return 'committed';
    });
  }

  async advanceTable(input: {
    runId: string;
    nextTable: EncryptionRotationTable | null;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void> {
    const db = await this.getDb();
    await db
      .update(encryptionRotationRuns)
      .set({
        currentTable: input.nextTable,
        checkpointId: null,
        scannedCount: input.scannedCount,
        rotatedCount: input.rotatedCount,
        updatedAt: new Date(),
      })
      .where(eq(encryptionRotationRuns.id, input.runId));
  }

  async failRun(input: {
    runId: string;
    failureClass: EncryptionRotationFailureClass;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void> {
    const db = await this.getDb();
    await db
      .update(encryptionRotationRuns)
      .set({
        status: 'failed',
        failureClass: input.failureClass,
        scannedCount: input.scannedCount,
        rotatedCount: input.rotatedCount,
        updatedAt: new Date(),
      })
      .where(eq(encryptionRotationRuns.id, input.runId));
  }

  async completeRun(input: {
    runId: string;
    scannedCount: number;
    rotatedCount: number;
  }): Promise<void> {
    const db = await this.getDb();
    await db
      .update(encryptionRotationRuns)
      .set({
        status: 'completed',
        currentTable: null,
        checkpointId: null,
        failureClass: null,
        scannedCount: input.scannedCount,
        rotatedCount: input.rotatedCount,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(encryptionRotationRuns.id, input.runId));
  }

  private async getDb(): Promise<typeof import('../db/client').db> {
    this.dbPromise ??= import('../db/client').then(({ db }) => db);
    return this.dbPromise;
  }
}

function toRotationRun(row: typeof encryptionRotationRuns.$inferSelect): EncryptionRotationRun {
  if (!isRotationStatus(row.status)) throw new Error('Invalid encryption rotation run status');
  if (row.currentTable !== null && !isRotationTable(row.currentTable)) {
    throw new Error('Invalid encryption rotation checkpoint table');
  }
  if (row.failureClass !== null && !isFailureClass(row.failureClass)) {
    throw new Error('Invalid encryption rotation failure class');
  }

  return {
    id: row.id,
    activeKeyId: row.activeKeyId,
    status: row.status,
    currentTable: row.currentTable,
    checkpointId: row.checkpointId,
    scannedCount: row.scannedCount,
    rotatedCount: row.rotatedCount,
    failureClass: row.failureClass,
  };
}

function isRotationStatus(value: string): value is EncryptionRotationRun['status'] {
  return value === 'running' || value === 'failed' || value === 'completed';
}

function isRotationTable(value: string): value is EncryptionRotationTable {
  return (ENCRYPTION_ROTATION_TABLES as readonly string[]).includes(value);
}

function isFailureClass(value: string): value is EncryptionRotationFailureClass {
  return value === 'decryption_failed' || value === 'rotation_failed';
}

function parseCommandOptions(argumentsList: string[]): CommandOptions {
  const options: CommandOptions = { execute: false, batchSize: DEFAULT_BATCH_SIZE };

  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    const value = argumentsList[index + 1];

    switch (argument) {
      case '--execute':
        options.execute = true;
        break;
      case '--run-id':
        options.runId = requireOptionValue(argument, value);
        index += 1;
        break;
      case '--resume':
        options.resumeRunId = requireOptionValue(argument, value);
        index += 1;
        break;
      case '--batch-size':
        options.batchSize = parseBatchSize(requireOptionValue(argument, value));
        index += 1;
        break;
      default:
        throw new Error('Unsupported encryption rotation command option');
    }
  }

  if (options.runId && options.resumeRunId) {
    throw new Error('Choose either --run-id or --resume');
  }
  if (options.execute && !options.runId && !options.resumeRunId) {
    throw new Error('--execute requires --run-id or --resume');
  }
  if (!options.execute && (options.runId || options.resumeRunId)) {
    throw new Error('--run-id and --resume require --execute');
  }
  if (options.runId && !UUID_PATTERN.test(options.runId)) {
    throw new Error('--run-id must be a UUID');
  }
  if (options.resumeRunId && !UUID_PATTERN.test(options.resumeRunId)) {
    throw new Error('--resume must be a UUID');
  }

  return options;
}

function requireOptionValue(option: string, value: string | undefined): string {
  if (!value || value.startsWith('--')) throw new Error(`${option} requires a value`);
  return value;
}

function parseBatchSize(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1_000) {
    throw new Error('--batch-size must be a positive integer no greater than 1000');
  }
  return parsed;
}

class CommandOptionError extends Error {}

async function main(): Promise<void> {
  let options: CommandOptions;
  try {
    options = parseCommandOptions(process.argv.slice(2));
  } catch (error) {
    // Option messages name only the flag and the rule (for example "--run-id must be a UUID"), never data.
    throw new CommandOptionError(error instanceof Error ? error.message : 'Invalid command options');
  }
  const activeKeyId = getActiveEncryptionKeyId();
  const result = await runEncryptionRotation({
    repository: new DrizzleEncryptionRotationRepository(),
    cryptography: {
      activeKeyId,
      encrypt: (value) => {
        const ciphertext = encrypt(value);
        if (!ciphertext) throw new Error('Encryption rotation encountered an empty value');
        return ciphertext;
      },
      decrypt: (value) => decrypt(value) ?? '',
      isCiphertext: isCiphertextValue,
      classifyValue: classifyCiphertextValue,
      hashFindingText: computeFindingTextHash,
    },
    execute: options.execute,
    runId: options.runId,
    resumeRunId: options.resumeRunId,
    batchSize: options.batchSize,
  });

  console.log(formatEncryptionRotationSummary(result));
  if (result.status === 'failed') process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(
    error instanceof CommandOptionError ? `Encryption rotation failed: ${error.message}` : 'Encryption rotation failed',
  );
  process.exitCode = 1;
});
