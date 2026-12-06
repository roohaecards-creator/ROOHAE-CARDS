'use client';

/**
 * FILE PURPOSE:
 * Centralized, brand-consistent Roohae Cards modal & notification primitives.
 *
 * MAIN RESPONSIBILITY:
 * Houses RoohaeConfirmDialog, RoohaeDeleteDialog, RoohaeAlertDialog, and
 * RoohaeLoadingDialog built on Radix Dialog with warm ivory (#FBF9F4), charcoal
 * (#222222), muted gold (#C4AA78), and warm border (#E7E0D3) design tokens.
 */

import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, ShieldAlert, Trash2 } from 'lucide-react';
import { Button } from './basics';
import { Dialog, DialogContent } from './overlays';
import { cn } from '../lib/cn';

export type RoohaeDialogTone = 'default' | 'gold' | 'warning' | 'destructive' | 'success';

const TONE_ICON_WRAP: Record<RoohaeDialogTone, string> = {
  default: 'bg-[#F1ECE2] text-[#222222] border-[#E7E0D3]',
  gold: 'bg-[#F7F1E4] text-[#9A7B47] border-[#E5D7BC]',
  warning: 'bg-[#FCF5E8] text-[#9E6A21] border-[#EAD7B7]',
  destructive: 'bg-[#FBEFEE] text-[#A94442] border-[#EAD0CE]',
  success: 'bg-[#EFF6F1] text-[#3D6B4B] border-[#CFE0D3]',
};

export interface RoohaeConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: RoohaeDialogTone;
  loading?: boolean;
  icon?: ReactNode;
  children?: ReactNode;
  onConfirm: () => void | Promise<void>;
}

export function RoohaeConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'default',
  loading = false,
  icon,
  children,
  onConfirm,
}: RoohaeConfirmDialogProps) {
  const defaultIcon =
    tone === 'destructive' ? (
      <AlertTriangle className="h-4.5 w-4.5" />
    ) : tone === 'warning' ? (
      <ShieldAlert className="h-4.5 w-4.5" />
    ) : tone === 'success' ? (
      <CheckCircle2 className="h-4.5 w-4.5" />
    ) : (
      <Info className="h-4.5 w-4.5" />
    );

  return (
    <Dialog open={open} onOpenChange={(next) => (!loading ? onOpenChange(next) : undefined)}>
      <DialogContent
        title={title}
        description={description}
        hideClose={loading}
        className="max-w-md"
      >
        <div className="space-y-4">
          {children && (
            <div className="flex items-start gap-3.5">
              <div
                className={cn(
                  'flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border',
                  TONE_ICON_WRAP[tone],
                )}
              >
                {icon ?? defaultIcon}
              </div>
              <div className="min-w-0 flex-1 text-[13px] text-[#6E655B]">{children}</div>
            </div>
          )}

          <div className="flex flex-col-reverse gap-2.5 border-t border-[#E7E0D3]/70 pt-4 sm:flex-row sm:items-center sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={loading}
              onClick={() => onOpenChange(false)}
              className="h-10 rounded-xl border-[#E7E0D3] bg-[#F8F6F0] px-4 text-[#222222] hover:bg-[#EFEAE0]"
            >
              {cancelLabel}
            </Button>
            <Button
              type="button"
              loading={loading}
              onClick={() => void onConfirm()}
              className={cn(
                'h-10 rounded-xl px-5 font-medium',
                tone === 'destructive'
                  ? 'bg-[#A94442] text-white hover:bg-[#8E3533]'
                  : 'bg-[#222222] text-white hover:bg-[#353535]',
              )}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface RoohaeDeleteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  itemName?: string;
  preview?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
}

export function RoohaeDeleteDialog({
  open,
  onOpenChange,
  title,
  description,
  itemName,
  preview,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  loading = false,
  onConfirm,
}: RoohaeDeleteDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => (!loading ? onOpenChange(next) : undefined)}>
      <DialogContent
        title={title}
        description={description}
        hideClose={loading}
        className="max-w-md"
      >
        <div className="space-y-4">
          {(itemName || preview) && (
            <div className="flex items-center gap-3.5 rounded-2xl border border-[#E7E0D3] bg-[#F8F6F0] p-3">
              {preview ? (
                <div className="h-12 w-14 shrink-0 overflow-hidden rounded-xl border border-[#E7E0D3] bg-white">
                  {preview}
                </div>
              ) : (
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#EAD0CE] bg-[#FBEFEE] text-[#A94442]">
                  <Trash2 className="h-4.5 w-4.5" />
                </div>
              )}
              {itemName && (
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium text-[#222222]">{itemName}</p>
                  <p className="text-[11px] text-[#6E655B]">This action cannot be undone.</p>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col-reverse gap-2 border-t border-[#E7E0D3]/70 pt-4 sm:flex-row sm:items-center sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={loading}
              onClick={() => onOpenChange(false)}
              className="rounded-xl border-[#E7E0D3] bg-[#F8F6F0] text-[#222222] hover:bg-[#EFEAE0]"
            >
              {cancelLabel}
            </Button>
            <Button
              type="button"
              loading={loading}
              onClick={() => void onConfirm()}
              className="rounded-xl bg-[#A94442] font-medium text-white hover:bg-[#8E3533]"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {confirmLabel}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface RoohaeAlertDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  actionLabel?: string;
  tone?: RoohaeDialogTone;
  onAction?: () => void;
}

export function RoohaeAlertDialog({
  open,
  onOpenChange,
  title,
  description,
  actionLabel = 'Continue',
  tone = 'gold',
  onAction,
}: RoohaeAlertDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={title} description={description} className="max-w-sm">
        <div className="flex items-center justify-between gap-3 pt-2">
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium',
              TONE_ICON_WRAP[tone],
            )}
          >
            <CheckCircle2 className="h-3.5 w-3.5" />
            Roohae Studio
          </span>
          <Button
            type="button"
            onClick={() => {
              onAction?.();
              onOpenChange(false);
            }}
            className="rounded-xl bg-[#222222] px-5 text-white hover:bg-[#353535]"
          >
            {actionLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export interface RoohaeLoadingDialogProps {
  open: boolean;
  title: string;
  description?: string;
  fileName?: string;
}

export function RoohaeLoadingDialog({
  open,
  title,
  description,
  fileName,
}: RoohaeLoadingDialogProps) {
  return (
    <Dialog open={open} onOpenChange={() => undefined}>
      <DialogContent title={title} description={description} hideClose className="max-w-sm">
        <div className="flex items-center gap-3 rounded-2xl border border-[#E7E0D3] bg-[#F8F6F0] px-4 py-3">
          <Loader2 className="h-4.5 w-4.5 shrink-0 animate-spin text-[#C4AA78]" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-medium text-[#222222]">
              {fileName || 'Processing request…'}
            </p>
            <p className="text-[11px] text-[#6E655B]">Please wait a moment</p>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
