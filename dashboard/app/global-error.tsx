'use client';

import { ErrorState } from '@/components/ui';

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body className="antialiased">
        <ErrorState
          title="Application error"
          message={error?.message || 'A critical error occurred. Please try again.'}
          onRetry={reset}
        />
      </body>
    </html>
  );
}
