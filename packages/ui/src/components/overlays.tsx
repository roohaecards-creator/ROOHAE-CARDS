'use client';

/**
 * FILE PURPOSE:
 * Floating overlay and modal presentation primitives (Dialog, DropdownMenu, Popover, Tooltip).
 *
 * MAIN RESPONSIBILITY:
 * Provides accessible, animated Radix UI overlay wrappers styled with Roohae's warm aesthetic,
 * backdrop blurs, and portal positioning.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/editor/TopBar.tsx (Export dropdown menu, Preview dialog modal)
 * - packages/ui/src/editor/ContextMenu.tsx (context menu dropdowns)
 * - apps/admin & apps/user (creation modals, action dropdowns, and confirmation prompts)
 */

import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as DropdownPrimitive from '@radix-ui/react-dropdown-menu';
import * as PopoverPrimitive from '@radix-ui/react-popover';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { X } from 'lucide-react';
import { forwardRef, type ReactNode } from 'react';
import { cn } from '../lib/cn';

/* ----------------------------------------------------------------- Dialog */
// OVERLAY: DIALOG / MODAL
// Modal window container for previews, template creation forms, and confirmations.
export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.Close;

export const DialogContent = forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    title: string;
    description?: string;
    hideClose?: boolean;
  }
>(({ className, title, description, hideClose = false, children, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[#222222]/32 backdrop-blur-[6px] transition-opacity duration-200 motion-reduce:transition-none data-[state=open]:animate-fade-in" />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        'fixed left-1/2 top-1/2 z-50 w-[calc(100vw-2rem)] max-w-lg max-h-[90dvh] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-[24px] border border-[#E7E0D3] bg-[#FBF9F4] p-6 text-[#222222] shadow-[0_24px_64px_-16px_rgba(34,34,34,0.18),0_4px_16px_-4px_rgba(34,34,34,0.06)] focus:outline-none motion-reduce:animate-none animate-slide-up',
        className,
      )}
      {...props}
    >
      <div className="mb-4 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <DialogPrimitive.Title className="text-[19px] sm:text-[20px] font-primary font-semibold leading-snug tracking-tight text-[#222222]">
            {title}
          </DialogPrimitive.Title>
          {description && (
            <DialogPrimitive.Description className="mt-1.5 text-[13.5px] text-[#6E655B] font-secondary leading-relaxed">
              {description}
            </DialogPrimitive.Description>
          )}
        </div>
        {!hideClose && (
          <DialogPrimitive.Close
            aria-label="Close dialog"
            className="-mr-1.5 -mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#6E655B] transition-colors hover:bg-[#EFEAE0] hover:text-[#222222] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#C4AA78]/70"
          >
            <X className="h-4 w-4" />
          </DialogPrimitive.Close>
        )}
      </div>
      {children}
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
));
DialogContent.displayName = 'DialogContent';

export const RoohaeModal = DialogContent;

/* --------------------------------------------------------------- Dropdown */

export const DropdownMenu = DropdownPrimitive.Root;
export const DropdownMenuTrigger = DropdownPrimitive.Trigger;

export const DropdownMenuContent = forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <DropdownPrimitive.Portal>
    <DropdownPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        'z-50 min-w-[10rem] overflow-hidden rounded-2xl border border-[#E7DDD6] bg-[#FFFDF9] p-1.5 shadow-md animate-fade-in',
        className,
      )}
      {...props}
    />
  </DropdownPrimitive.Portal>
));
DropdownMenuContent.displayName = 'DropdownMenuContent';

export const DropdownMenuItem = forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Item> & { destructive?: boolean }
>(({ className, destructive, ...props }, ref) => (
  <DropdownPrimitive.Item
    ref={ref}
    className={cn(
      'flex cursor-pointer select-none items-center gap-2 rounded-xl px-3 py-2 text-[14px] outline-none transition-colors',
      destructive
        ? 'text-[#B35B5B] focus:bg-[#B35B5B]/10'
        : 'text-[#1F1F1F] focus:bg-[#F8F4EF] focus:text-[#1F1F1F]',
      className,
    )}
    {...props}
  />
));
DropdownMenuItem.displayName = 'DropdownMenuItem';

export const DropdownMenuSeparator = forwardRef<
  React.ElementRef<typeof DropdownPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof DropdownPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <DropdownPrimitive.Separator
    ref={ref}
    className={cn('my-1 h-px bg-[#E7DDD6]', className)}
    {...props}
  />
));
DropdownMenuSeparator.displayName = 'DropdownMenuSeparator';

/* ---------------------------------------------------------------- Popover */

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;

export const PopoverContent = forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        'z-50 rounded-2xl border border-[#E7DDD6] bg-[#FFFDF9] p-4 shadow-md animate-fade-in',
        className,
      )}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = 'PopoverContent';

/* ---------------------------------------------------------------- Tooltip */

export function Tip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <TooltipPrimitive.Root>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          sideOffset={6}
          className="z-50 rounded-xl bg-[#1F1F1F] px-3 py-2 text-[12px] font-medium text-white shadow-md animate-fade-in"
        >
          {label}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}
