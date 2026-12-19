import { describe, expect, it } from 'vitest';

import {
  MIGRATION_0068_FOREIGN_KEYS,
  planForeignKeyRenames,
  type ActualForeignKey,
  type ExpectedForeignKey,
} from '@/lib/migration-fk-alignment';

const expected: ExpectedForeignKey[] = [
  { table: 'invoices', name: 'invoices_client_id_clients_id_fk', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
];

describe('planForeignKeyRenames', () => {
  it('renames a hand-applied default-named constraint to the Drizzle name', () => {
    const actual: ActualForeignKey[] = [
      { table: 'invoices', name: 'invoices_client_id_fkey', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
    ];
    expect(planForeignKeyRenames(expected, actual)).toEqual({
      aligned: [],
      renames: [{ table: 'invoices', from: 'invoices_client_id_fkey', to: 'invoices_client_id_clients_id_fk' }],
      blockers: [],
    });
  });

  it('leaves a constraint that already has the expected name alone', () => {
    const actual: ActualForeignKey[] = [
      { table: 'invoices', name: 'invoices_client_id_clients_id_fk', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
    ];
    expect(planForeignKeyRenames(expected, actual)).toEqual({
      aligned: ['invoices_client_id_clients_id_fk'],
      renames: [],
      blockers: [],
    });
  });

  it('blocks when a constraint has the expected name but a different shape', () => {
    const actual: ActualForeignKey[] = [
      { table: 'invoices', name: 'invoices_client_id_clients_id_fk', columns: ['service_engagement_id'], referencedTable: 'service_engagements', referencedColumns: ['id'] },
    ];
    expect(planForeignKeyRenames(expected, actual)).toEqual({
      aligned: [],
      renames: [],
      blockers: [{ name: 'invoices_client_id_clients_id_fk', reason: 'mismatched' }],
    });
  });

  it('does not match a constraint on another column or another referenced table', () => {
    const actual: ActualForeignKey[] = [
      { table: 'invoices', name: 'invoices_service_engagement_id_fkey', columns: ['service_engagement_id'], referencedTable: 'clients', referencedColumns: ['id'] },
      { table: 'invoices', name: 'invoices_client_id_fkey', columns: ['client_id'], referencedTable: 'user', referencedColumns: ['id'] },
    ];
    const plan = planForeignKeyRenames(expected, actual);
    expect(plan.renames).toEqual([]);
    expect(plan.blockers).toEqual([
      { name: 'invoices_client_id_clients_id_fk', reason: 'missing' },
    ]);
  });

  it('does not match a constraint that references a different column', () => {
    const actual: ActualForeignKey[] = [
      { table: 'invoices', name: 'invoices_client_id_fkey', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['user_id'] },
    ];
    expect(planForeignKeyRenames(expected, actual).blockers).toEqual([{ name: 'invoices_client_id_clients_id_fk', reason: 'missing' }]);
  });

  it('refuses to guess when two constraints match the same columns', () => {
    const actual: ActualForeignKey[] = [
      { table: 'invoices', name: 'invoices_client_id_fkey', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
      { table: 'invoices', name: 'invoices_client_id_fkey1', columns: ['client_id'], referencedTable: 'clients', referencedColumns: ['id'] },
    ];
    const plan = planForeignKeyRenames(expected, actual);
    expect(plan.renames).toEqual([]);
    expect(plan.blockers).toEqual([{ name: 'invoices_client_id_clients_id_fk', reason: 'ambiguous' }]);
  });

  it('lists the five foreign keys migration 0068 drops by name', () => {
    expect(MIGRATION_0068_FOREIGN_KEYS.map((fk) => fk.name)).toEqual([
      'client_agreements_client_id_clients_id_fk',
      'disclosure_acknowledgments_agreement_id_client_agreements_id_fk',
      'invoices_client_id_clients_id_fk',
      'services_rendered_events_client_id_clients_id_fk',
      'client_fee_terms_client_id_clients_id_fk',
    ]);
  });
});
