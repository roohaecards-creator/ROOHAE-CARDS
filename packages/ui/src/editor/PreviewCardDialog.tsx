'use client';

/**
 * FILE PURPOSE:
 * Multi-page, read-only 3D Flip Card Preview modal for User and Admin Editors.
 *
 * MAIN RESPONSIBILITY:
 * Renders the currently active editor page and its paired Front/Back counterpart
 * without mutating the DesignDocument or changing the Editor's active page.
 */

import { Loader2, RefreshCw } from 'lucide-react';
import type { PreviewPairState } from '@roohae/editor-sdk';
import { Button } from '../components/basics';
import { Dialog, DialogContent } from '../components/overlays';

export interface PreviewCardDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pair: PreviewPairState | null;
  initialImageUrl: string | null;
  pairedImageUrl: string | null;
  loading?: boolean;
  onFlip: () => void;
}

export function PreviewCardDialog({
  open,
  onOpenChange,
  pair,
  initialImageUrl,
  pairedImageUrl,
  loading = false,
  onFlip,
}: PreviewCardDialogProps) {
  const canFlip = Boolean(pair?.canFlip && pairedImageUrl && !loading);
  const sideLabel = pair
    ? `Page ${pair.cardNumber} · ${pair.currentSide === 'front' ? 'Front' : 'Back'} Page`
    : '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Preview"
        className="max-w-4xl bg-[#F8F4EF]"
        style={{
          backgroundImage: 'radial-gradient(#D6CFC4 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
      >
        <div className="flex flex-col items-center justify-center min-h-[50vh]">
          {loading || !initialImageUrl || !pair ? (
            <div className="flex flex-col items-center justify-center gap-3 py-16 text-sm text-[#6E655B]">
              <Loader2 className="h-6 w-6 animate-spin text-[#C5A572]" />
              <span>Rendering preview…</span>
            </div>
          ) : (
            <div
              className={`relative w-full max-w-2xl h-[65vh] [perspective:2000px] group ${
                canFlip ? 'cursor-pointer' : 'cursor-default'
              }`}
              onClick={() => canFlip && onFlip()}
            >
              <div
                className={`relative w-full h-full transition-transform duration-700 [transform-style:preserve-3d] ${
                  pair.isFlipped ? '[transform:rotateY(180deg)]' : ''
                }`}
              >
                {/* Initial side (the currently selected editor page) */}
                <div className="absolute inset-0 [backface-visibility:hidden] flex items-center justify-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={initialImageUrl}
                    alt={`Page ${pair.cardNumber} ${pair.initialSide} preview`}
                    className="max-w-full max-h-full object-contain shadow-2xl rounded-sm ring-1 ring-slate-900/5 bg-white"
                  />
                </div>

                {/* Paired opposite side */}
                {pair.canFlip && pairedImageUrl && (
                  <div className="absolute inset-0 [backface-visibility:hidden] [transform:rotateY(180deg)] flex items-center justify-center">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={pairedImageUrl}
                      alt={`Page ${pair.cardNumber} ${pair.pairedSide} preview`}
                      className="max-w-full max-h-full object-contain shadow-2xl rounded-sm ring-1 ring-slate-900/5 bg-white"
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          {pair && !loading && (
            <div className="mt-6 flex items-center gap-3">
              <Button
                type="button"
                variant="outline"
                disabled={!canFlip}
                onClick={onFlip}
                className="rounded-full shadow-sm"
              >
                <RefreshCw className="h-4 w-4" />
                Flip Card
              </Button>
              <span className="text-sm text-[#6E655B]" data-testid="preview-side-label">
                {sideLabel}
              </span>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
