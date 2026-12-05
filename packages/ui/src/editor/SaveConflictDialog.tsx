'use client';

/**
 * FILE PURPOSE:
 * Modal prompt shown when a 409 optimistic-concurrency revision conflict occurs
 * while saving in an editor.
 *
 * MAIN RESPONSIBILITY:
 * Lets the user choose between reloading the latest saved version from the server
 * (discarding local conflicting edits) or explicitly saving their local edits on top
 * of the latest revision.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/save-manager.ts
 * - apps/admin/src/app/editor/[templateId]/page.tsx
 * - apps/user/src/components/ProjectEditor.tsx
 */

import { AlertTriangle, RefreshCw, Save } from 'lucide-react';
import { Button } from '../components/basics';
import { Dialog, DialogContent } from '../components/overlays';
import type { SaveConflictInfo } from '../lib/save-controller';

export interface SaveConflictDialogProps {
  conflict: SaveConflictInfo | null;
  busy?: boolean;
  onReloadLatest: () => void;
  onOverwriteMine: () => void;
}

export function SaveConflictDialog({
  conflict,
  busy = false,
  onReloadLatest,
  onOverwriteMine,
}: SaveConflictDialogProps) {
  return (
    <Dialog open={Boolean(conflict)}>
      <DialogContent
        title="Newer Version Detected"
        className="max-w-md rounded-2xl border border-[#E7DDD6] bg-[#FFFDF9] p-6"
      >
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-[16px] font-semibold text-[#1F1F1F]">
              Newer Version Detected
            </h3>
            <p className="text-[13px] leading-relaxed text-[#6B6B6B]">
              {conflict?.message ||
                'This design was saved in another tab or session. Reload the latest saved design or save your current changes over it.'}
            </p>
            {conflict && conflict.serverRevision >= 0 && (
              <p className="text-[11px] font-medium text-[#8C7B65]">
                Server revision #{conflict.serverRevision}
                {conflict.updatedAt
                  ? ` · updated ${new Date(conflict.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                  : ''}
              </p>
            )}
          </div>
        </div>

        <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button
            variant="outline"
            onClick={onReloadLatest}
            disabled={busy}
            className="gap-1.5 rounded-xl border-[#E7DDD6]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reload latest
          </Button>
          <Button
            onClick={onOverwriteMine}
            disabled={busy}
            className="gap-1.5 rounded-xl bg-[#1F1F1F] text-white hover:bg-[#1F1F1F]/90"
          >
            <Save className="h-3.5 w-3.5" />
            Save my version
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
