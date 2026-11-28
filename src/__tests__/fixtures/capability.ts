import type { AdminSessionUser } from '@/lib/admin-session';

export const staffUser: AdminSessionUser = { id: 'staff-1', email: 'staff@example.com', role: 'staff' };
export const adminUser: AdminSessionUser = { id: 'admin-1', email: 'admin@example.com', role: 'admin' };
export const superAdminUser: AdminSessionUser = { id: 'super-1', email: 'super@example.com', role: 'super_admin' };
