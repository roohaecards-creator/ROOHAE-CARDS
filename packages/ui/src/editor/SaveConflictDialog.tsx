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
        description="Choose whether to load the latest saved version or keep your current canvas edits."
        hideClose
        className="max-w-md"
      >
        <div className="space-y-4">
          <div className="flex items-start gap-3.5 rounded-2xl border border-[#EAD7B7] bg-[#F8F6F0] p-3.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#EAD7B7] bg-[#FCF5E8] text-[#9E6A21]">
              <AlertTriangle className="h-4.5 w-4.5" />
            </div>
            <div className="min-w-0 flex-1 space-y-2">
              <p className="text-[13px] leading-relaxed text-[#222222]">
                {conflict?.message ||
                  'This design was saved in another tab or session. Reload the latest saved design or save your current changes over it.'}
              </p>
              {conflict && conflict.serverRevision >= 0 && (
                <p className="inline-flex items-center rounded-full border border-[#E7E0D3] bg-[#FBF9F4] px-2.5 py-0.5 text-[11px] font-medium text-[#6E655B]">
                  Server revision #{conflict.serverRevision}
                  {conflict.updatedAt
                    ? ` · updated ${new Date(conflict.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
                    : ''}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-col-reverse gap-2 border-t border-[#E7E0D3]/70 pt-4 sm:flex-row sm:items-center sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={onReloadLatest}
              disabled={busy}
              className="gap-1.5 rounded-xl !border-[#E7E0D3] bg-[#F8F6F0] text-[#222222] hover:bg-[#EFEAE0]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Reload latest
            </Button>
            <Button
              type="button"
              onClick={onOverwriteMine}
              loading={busy}
              className="gap-1.5 rounded-xl bg-[#222222] font-medium text-white hover:bg-[#353535]"
            >
              <Save className="h-3.5 w-3.5" />
              Save my version
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
