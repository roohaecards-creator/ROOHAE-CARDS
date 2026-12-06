'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from '@roohae/ui';

export default function GlobalRouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[UserRouteError]', { message: error.message, digest: error.digest });
  }, [error]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#F8F4EF] px-6 text-center">
      <div className="max-w-md rounded-3xl border border-[#E7DDD6] bg-[#FFFDF9] p-8 shadow-sm">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-[#FBEFEE] text-[#A94442]">
          <AlertTriangle className="h-6 w-6" />
        </div>
        <h1 className="text-xl font-semibold text-[#1F1F1F]">Unable to display this page</h1>
        <p className="mt-2 text-sm text-[#6B6B6B]">
          Any saved designs and local recovery drafts remain safe. You can retry without reloading the browser.
        </p>
        {error.digest && (
          <p className="mt-2 text-xs text-[#7A6B53]">Reference: {error.digest}</p>
        )}
        <div className="mt-6 flex items-center justify-center gap-3">
          <Button type="button" variant="primary" onClick={reset}>
            <RotateCcw className="h-4 w-4" /> Retry
          </Button>
          <Link
            href="/dashboard"
            className="inline-flex h-10 items-center justify-center rounded-2xl border border-[#E7DDD6] bg-white px-4 text-sm font-medium text-[#1F1F1F] hover:bg-[#F8F4EF]"
          >
            Back to Home
          </Link>
        </div>
      </div>
    </div>
  );
}
