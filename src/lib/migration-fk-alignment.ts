/**
 * Plans renames that align hand-applied foreign key names with the Drizzle names a shipped migration expects.
 *
 * Part of the schema history was applied by hand, so some constraints carry Postgres default names
 * (`<table>_<column>_fkey`) instead of Drizzle's (`<table>_<column>_<ref>_<refcolumn>_fk`). A migration that drops
 * a constraint by its Drizzle name then fails with 42704 (for example 0068). Shipped migrations are never
 * edited, so `scripts/align-migration-fk-names.ts` renames the existing constraint first. Renaming changes no
 * behavior. Matching is by table, columns, referenced table and referenced columns (all in `public`), never by
 * guessing the old name.
 */

export type ExpectedForeignKey = {
  table: string;
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
};

export type ActualForeignKey = ExpectedForeignKey;

export type ForeignKeyRename = { table: string; from: string; to: string };

export type ForeignKeyBlocker = { name: string; reason: 'missing' | 'ambiguous' | 'mismatched' };

export type ForeignKeyRenamePlan = {
  aligned: string[];
  renames: ForeignKeyRename[];
  blockers: ForeignKeyBlocker[];
};

/** The foreign keys migration 0068 drops and re-adds by name (see drizzle/0068_client_lifecycle_archive.sql). */
export const MIGRATION_0068_FOREIGN_KEYS: readonly ExpectedForeignKey[] = [
  { table: 'client_agreements', name: 'client_agreements_client_id_clients_id_fk', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
  {
    table: 'disclosure_acknowledgments',
    name: 'disclosure_acknowledgments_agreement_id_client_agreements_id_fk',
    columns: ['agreement_id'],
    referencedTable: 'client_agreements',
    referencedColumns: ['id'],
  },
  { table: 'invoices', name: 'invoices_client_id_clients_id_fk', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
  {
    table: 'services_rendered_events',
    name: 'services_rendered_events_client_id_clients_id_fk',
    columns: ['client_id'],
    referencedTable: 'clients',
    referencedColumns: ['id'],
  },
  { table: 'client_fee_terms', name: 'client_fee_terms_client_id_clients_id_fk', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
];

const sameColumns = (a: string[], b: string[]) => a.length === b.length && a.every((column, index) => column === b[index]);

export function planForeignKeyRenames(
  expected: readonly ExpectedForeignKey[],
  actual: readonly ActualForeignKey[],
): ForeignKeyRenamePlan {
  const plan: ForeignKeyRenamePlan = { aligned: [], renames: [], blockers: [] };
  for (const fk of expected) {
    const onTable = actual.filter((candidate) => candidate.table === fk.table);
    const sameShape = (candidate: ActualForeignKey) =>
      candidate.referencedTable === fk.referencedTable &&
      sameColumns(candidate.columns, fk.columns) &&
      sameColumns(candidate.referencedColumns, fk.referencedColumns);
    const named = onTable.find((candidate) => candidate.name === fk.name);
    if (named) {
      // A correctly named constraint on another relationship would make the migration drop the wrong constraint.
      if (sameShape(named)) plan.aligned.push(fk.name);
      else plan.blockers.push({ name: fk.name, reason: 'mismatched' });
      continue;
    }
    const matches = onTable.filter(sameShape);
    if (matches.length === 1) plan.renames.push({ table: fk.table, from: matches[0].name, to: fk.name });
    else plan.blockers.push({ name: fk.name, reason: matches.length === 0 ? 'missing' : 'ambiguous' });
  }
  return plan;
}
