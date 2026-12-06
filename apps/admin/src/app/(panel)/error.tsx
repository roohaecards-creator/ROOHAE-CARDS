'use client';

import { useEffect } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { Button } from '@roohae/ui';

export default function AdminPanelError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[AdminPanelError]', { message: error.message, digest: error.digest });
  }, [error]);

  return (
    <div className="mx-auto flex min-h-[60vh] max-w-lg flex-col items-center justify-center px-6 text-center">
      <div className="w-full rounded-3xl border border-[#E7DDD6] bg-[#FFFDF9] p-8 shadow-sm">
        <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[#FBEFEE] text-[#A94442]">
          <AlertTriangle className="h-5 w-5" />
        </div>
        <h2 className="text-lg font-semibold text-[#1F1F1F]">Panel error</h2>
        <p className="mt-1.5 text-sm text-[#6B6B6B]">
          Retry rendering this panel without losing your session.
        </p>
        {error.digest && <p className="mt-2 text-xs text-[#7A6B53]">Ref: {error.digest}</p>}
        <Button type="button" variant="primary" className="mt-5" onClick={reset}>
          <RotateCcw className="h-4 w-4" /> Retry
        </Button>
      </div>
    </div>
  );
}
