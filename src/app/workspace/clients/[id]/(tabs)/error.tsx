'use client';

import { Button } from '@/components/ui/Button';

export default function ClientTabError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" className="flex min-h-[200px] flex-col items-center justify-center gap-4 text-center">
      <p className="text-sm text-muted-foreground">Something went wrong loading this tab</p>
      <Button onClick={reset}>Try again</Button>
    </div>
  );
}
