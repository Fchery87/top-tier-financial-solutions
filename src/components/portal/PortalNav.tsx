'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { LayoutDashboard, FileUp, MessageSquare, FileSignature, FileText, Landmark, SlidersHorizontal } from 'lucide-react';

export const PORTAL_TABS = [
  { href: '/portal', label: 'Overview', icon: LayoutDashboard },
  { href: '/portal/documents', label: 'Documents', icon: FileUp },
  { href: '/portal/messages', label: 'Messages', icon: MessageSquare },
  { href: '/portal/agreement', label: 'Agreement', icon: FileSignature },
  { href: '/portal/audit-report', label: 'Audit Report', icon: FileText },
  { href: '/portal/payment-method', label: 'Billing & Payment', icon: Landmark },
  { href: '/portal/preferences', label: 'Preferences', icon: SlidersHorizontal },
] as const;

/** Portal tabs. The strip scrolls sideways on its own on narrow screens, so the page itself never does. */
export default function PortalNav() {
  const pathname = usePathname();

  return (
    <nav aria-label="Portal" className="border-y border-border/70 bg-background/80 px-4 md:px-6">
      <div className="container mx-auto flex items-center gap-1 overflow-x-auto">
        {PORTAL_TABS.map((tab) => {
          const isActive = pathname === tab.href;
          const Icon = tab.icon;
          return (
            <Link
              key={tab.href}
              href={tab.href}
              aria-current={isActive ? 'page' : undefined}
              className={`flex min-h-[44px] items-center gap-2 whitespace-nowrap border-b-2 px-3 py-3 text-sm font-medium transition-colors md:px-4 ${
                isActive
                  ? 'border-secondary text-foreground'
                  : 'border-transparent text-muted-foreground hover:border-border hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              {tab.label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
