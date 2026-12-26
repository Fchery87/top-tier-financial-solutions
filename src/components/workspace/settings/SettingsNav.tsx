'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cn } from '@/lib/utils';
import { useAdminRole } from '@/contexts/AdminContext';
import type { Capability } from '@/lib/capabilities';

interface SettingsLink {
  name: string;
  href: string;
  capability?: Capability;
}

export const SETTINGS_LINKS: SettingsLink[] = [
  { name: 'System', href: '/workspace/settings' },
  { name: 'Company Details', href: '/workspace/settings/company' },
  { name: 'Fee Schedules', href: '/workspace/settings/fee-schedules' },
  { name: 'Letter Library', href: '/workspace/settings/letter-library' },
  { name: 'Creditor Addresses', href: '/workspace/settings/creditor-addresses' },
  { name: 'Email Templates', href: '/workspace/settings/email-templates' },
  { name: 'Team & Roles', href: '/workspace/settings/team', capability: 'team:manage' },
];

export function SettingsNav() {
  const pathname = usePathname() ?? '';
  const { can } = useAdminRole();
  const links = SETTINGS_LINKS.filter((link) => !link.capability || can(link.capability));

  return (
    <nav aria-label="Settings sections" className="flex flex-wrap gap-1 border-b border-border pb-2">
      {links.map((link) => {
        const active = link.href === '/workspace/settings'
          ? pathname === link.href
          : pathname === link.href || pathname.startsWith(`${link.href}/`);
        return (
          <Link
            key={link.href}
            href={link.href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
              active ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
            )}
          >
            {link.name}
          </Link>
        );
      })}
    </nav>
  );
}
