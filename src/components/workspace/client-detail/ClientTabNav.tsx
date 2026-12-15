'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export const CLIENT_TABS = [
  { slug: 'overview', label: 'Overview' },
  { slug: 'documents', label: 'Documents' },
  { slug: 'reports', label: 'Reports' },
  { slug: 'disputes', label: 'Disputes' },
  { slug: 'scores', label: 'Scores' },
  { slug: 'messages', label: 'Messages' },
  { slug: 'tasks', label: 'Tasks' },
  { slug: 'notes', label: 'Notes' },
  { slug: 'agreements', label: 'Agreements' },
  { slug: 'billing', label: 'Billing' },
] as const;

export function ClientTabNav({ clientId }: { clientId: string }) {
  const pathname = usePathname() ?? '';
  const base = `/workspace/clients/${clientId}`;
  return (
    <nav aria-label="Client sections" className="overflow-x-auto border-b border-border">
      <ul className="flex min-w-max gap-1">
        {CLIENT_TABS.map(({ slug, label }) => {
          const href = `${base}/${slug}`;
          const active = pathname === href || pathname.startsWith(`${href}/`);
          return (
            <li key={slug}>
              <Link
                href={href}
                aria-current={active ? 'page' : undefined}
                className={`inline-flex min-h-11 items-center border-b-2 px-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] ${
                  active
                    ? 'border-secondary font-semibold text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
              >
                {label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
