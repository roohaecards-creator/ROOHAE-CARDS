'use client';

import { History, RotateCcw, Eye, CheckCircle2 } from 'lucide-react';
import { useState } from 'react';
import type { TemplateVersion } from '@roohae/shared';
import { Button } from '../components/basics';
import { Dialog, DialogContent } from '../components/overlays';
import { RoohaeConfirmDialog } from '../components/RoohaeDialogs';

export function TemplateVersionHistoryDialog({
  open,
  onOpenChange,
  templateTitle,
  versions,
  loading,
  restoring,
  onRestoreVersion,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templateTitle: string;
  versions: TemplateVersion[];
  loading?: boolean;
  restoring?: boolean;
  onRestoreVersion: (versionId: string) => Promise<void> | void;
}) {
  const [confirmTarget, setConfirmTarget] = useState<TemplateVersion | null>(null);
  const [previewTarget, setPreviewTarget] = useState<TemplateVersion | null>(null);

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          title="Published version history"
          description={`Immutable published snapshots for ${templateTitle || 'this template'}. Restoring creates a new version without altering past records.`}
          className="max-w-2xl"
        >
          <div className="mt-2 max-h-[55vh] overflow-y-auto space-y-2.5 pr-1">
            {loading ? (
              <div className="py-10 text-center text-sm text-[#6E655B]">
                Loading published versions…
              </div>
            ) : versions.length === 0 ? (
              <div className="rounded-2xl border border-[#E7E0D3] bg-[#F8F6F0] px-5 py-8 text-center">
                <History className="mx-auto mb-2 h-6 w-6 text-[#C4AA78]" />
                <p className="text-sm font-medium text-[#222222]">No published versions yet</p>
                <p className="mt-1 text-xs text-[#6E655B]">
                  Publish this template to create its first immutable snapshot.
                </p>
              </div>
            ) : (
              versions.map((ver) => {
                const isLive = ver.status === 'published';
                return (
                  <div
                    key={ver.id}
                    className={`flex items-center justify-between gap-3 rounded-2xl border px-3.5 py-3 transition-colors ${
                      isLive
                        ? 'border-[#C4AA78]/60 bg-[#F7F1E4]/55'
                        : 'border-[#E7E0D3] bg-[#F8F6F0]/80'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <div className="h-12 w-12 shrink-0 overflow-hidden rounded-xl border border-[#E7E0D3] bg-white flex items-center justify-center">
                        {ver.thumbnailUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={ver.thumbnailUrl}
                            alt={`Version ${ver.versionNumber}`}
                            className="h-full w-full object-cover"
                          />
                        ) : (
                          <span className="text-[11px] font-semibold text-[#6E655B]">
                            v{ver.versionNumber}
                          </span>
                        )}
                      </div>

                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-[#222222]">
                            Version {ver.versionNumber}
                          </span>
                          {isLive && (
                            <span className="inline-flex items-center gap-1 rounded-full border border-[#CFE0D3] bg-[#EDF4EF] px-2 py-0.5 text-[11px] font-medium text-[#2B5337]">
                              <CheckCircle2 className="h-3 w-3" /> Live
                            </span>
                          )}
                          {ver.restoredFromVersionNumber ? (
                            <span className="rounded-full border border-[#E7E0D3] bg-white/80 px-2 py-0.5 text-[11px] text-[#6E655B]">
                              Restored from v{ver.restoredFromVersionNumber}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 truncate text-xs text-[#6E655B]">
                          Published {new Date(ver.publishedAt).toLocaleString()}
                          {ver.publishedByUser?.name ? ` · ${ver.publishedByUser.name}` : ''}
                        </p>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      {ver.thumbnailUrl && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setPreviewTarget(ver)}
                        >
                          <Eye className="h-3.5 w-3.5" /> Preview
                        </Button>
                      )}
                      {!isLive && (
                        <Button
                          size="sm"
                          variant="outline"
                          loading={restoring}
                          onClick={() => setConfirmTarget(ver)}
                        >
                          <RotateCcw className="h-3.5 w-3.5" /> Restore
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={Boolean(previewTarget)}
        onOpenChange={(next) => {
          if (!next) setPreviewTarget(null);
        }}
      >
        <DialogContent
          title={previewTarget ? `Version ${previewTarget.versionNumber} preview` : 'Preview'}
          description={
            previewTarget
              ? `Published ${new Date(previewTarget.publishedAt).toLocaleString()}`
              : undefined
          }
          className="max-w-xl"
        >
          {previewTarget?.thumbnailUrl && (
            <div className="flex items-center justify-center rounded-2xl border border-[#E7E0D3] bg-[#F8F6F0] p-6">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={previewTarget.thumbnailUrl}
                alt={`Version ${previewTarget.versionNumber}`}
                className="max-h-[55vh] max-w-full rounded-lg object-contain shadow-md bg-white"
              />
            </div>
          )}
        </DialogContent>
      </Dialog>

      <RoohaeConfirmDialog
        open={Boolean(confirmTarget)}
        onOpenChange={(next) => {
          if (!next) setConfirmTarget(null);
        }}
        title={
          confirmTarget
            ? `Restore Version ${confirmTarget.versionNumber} as a new version?`
            : 'Restore version?'
        }
        description="This publishes a new version using the restored snapshot and updates uncustomized user copies. Earlier versions remain preserved in history."
        confirmLabel="Restore & Publish"
        tone="default"
        loading={restoring}
        onConfirm={async () => {
          if (!confirmTarget) return;
          const id = confirmTarget.id;
          setConfirmTarget(null);
          await onRestoreVersion(id);
        }}
      />
    </>
  );
}
