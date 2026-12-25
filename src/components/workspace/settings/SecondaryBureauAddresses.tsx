import { Building2, ExternalLink } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/Card';

export interface SecondaryBureauAddress {
  id: string;
  name: string;
  address: string;
  phone: string;
  online_dispute: string;
  optOutLetter: boolean;
}

interface SecondaryBureauAddressesProps {
  bureaus: readonly SecondaryBureauAddress[];
}

const HEADING_ID = 'other-credit-agencies-heading';

function safeDisputeWebsiteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function SecondaryBureauAddresses({ bureaus }: SecondaryBureauAddressesProps) {
  return (
    <section aria-labelledby={HEADING_ID}>
      <Card className="border border-border bg-card">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm font-semibold">
            <Building2 aria-hidden="true" className="h-4 w-4 shrink-0 text-secondary" />
            <h2 id={HEADING_ID}>Other credit agencies</h2>
          </CardTitle>
          <CardDescription>
            Letters to these agencies use the addresses below. They are part of the app&apos;s setup and can&apos;t be edited here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {bureaus.length === 0 ? (
            <p className="text-sm text-muted-foreground">No agencies are configured.</p>
          ) : (
            <ul className="divide-y divide-border">
              {bureaus.map((bureau) => {
                const nameId = `secondary-agency-${bureau.id}-name`;
                const address = bureau.address.trim();
                const phone = bureau.phone.trim();
                const websiteUrl = safeDisputeWebsiteUrl(bureau.online_dispute);
                const optOutText = bureau.optOutLetter
                  ? 'Opt-out letter: available'
                  : 'Opt-out letter: not available yet';

                return (
                  <li key={bureau.id} aria-labelledby={nameId} className="py-4 first:pt-0 last:pb-0">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <h3 id={nameId} className="min-w-0 break-words text-sm font-semibold text-foreground">
                        {bureau.name}
                      </h3>
                      <span className="inline-flex w-fit max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground">
                        <span
                          aria-hidden="true"
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${bureau.optOutLetter ? 'bg-up' : 'bg-muted-foreground/50'}`}
                        />
                        <span>{optOutText}</span>
                      </span>
                    </div>

                    <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <p className="min-w-0 whitespace-pre-line break-words text-sm leading-relaxed text-foreground/90">
                        {address}
                      </p>

                      {(phone || websiteUrl) && (
                        <div className="min-w-0 space-y-1.5 text-sm text-muted-foreground">
                          {phone && (
                            <p className="break-words">
                              <span className="text-foreground/80">Phone: </span>
                              <span className="font-mono tabular-nums">{phone}</span>
                            </p>
                          )}
                          {websiteUrl && (
                            <p className="break-words">
                              <a
                                href={websiteUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Dispute website for ${bureau.name} (opens in a new tab)`}
                                className="inline-flex items-center gap-1 rounded-sm font-medium text-secondary underline underline-offset-2 hover:text-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                              >
                                <span>Dispute website</span>
                                <ExternalLink aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                              </a>
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
