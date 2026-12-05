'use client';

/**
 * FILE PURPOSE:
 * Top navigation and primary action header for the editor workspace.
 *
 * MAIN RESPONSIBILITY:
 * Displays document title, breadcrumbs, history controls (Undo/Redo),
 * real-time autosave indicators, and action triggers (Preview, Export, Publish).
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/editor/EditorWorkspace.tsx
 * - packages/editor-sdk (RoohaeEditor undo/redo actions)
 * - apps/admin & apps/user (handles onBack, onPreview, and title mutations)
 */

import { ArrowLeft, Check, ChevronRight, Keyboard, Loader2, Monitor, Redo2, Share2, Undo2, WifiOff } from 'lucide-react';
import { memo, type ReactNode } from 'react';
import type { RoohaeEditor } from '@roohae/editor-sdk';
import { Button } from '../components/basics';
import { Tip } from '../components/overlays';
import type { SaveStatus } from '../lib/save-controller';

export type { SaveStatus };

const SAVE_DOT: Record<SaveStatus, string> = {
  saved: 'bg-[#4F7A5A]',
  saving: 'bg-[#C5A572] animate-pulse',
  dirty: 'bg-[#C5A572]',
  error: 'bg-[#B35B5B]',
  offline: 'bg-[#8C7B65]',
};

const SAVE_TEXT: Record<SaveStatus, string> = {
  saved: 'All changes saved',
  saving: 'Saving…',
  dirty: 'Unsaved changes',
  error: 'Save failed',
  offline: 'Offline · Sync pending',
};

function formatSavedTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export const EditorTopBar = memo(function EditorTopBar({
  title,
  onTitleChange,
  onBack,
  onPreview,
  editor,
  canUndo,
  canRedo,
  saveStatus,
  lastSavedAt,
  saveError,
  onRetrySave,
  actions,
}: {
  title: string;
  onTitleChange?: (title: string) => void;
  onBack: () => void;
  onPreview?: () => void;
  editor: RoohaeEditor | null;
  canUndo: boolean;
  canRedo: boolean;
  saveStatus?: SaveStatus;
  lastSavedAt?: number | null;
  saveError?: string | null;
  onRetrySave?: () => void;
  actions?: ReactNode;
}) {
  return (
    <header className="flex h-[64px] w-full min-w-0 shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-[#E7DDD6] bg-[#FFFDF9] px-3 sm:px-4 shadow-sm">

      {/* ── Left: back + breadcrumb + undo/redo + document title ── */}
      <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
        <Tip label="Back to templates">
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onBack}
            aria-label="Back"
            className="shrink-0 text-[#6B6B6B] hover:text-[#1F1F1F] hover:bg-[#F8F4EF] rounded-xl"
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
        </Tip>

        {/* Breadcrumb */}
        <div className="hidden xl:flex min-w-0 items-center gap-1.5 text-[12px] text-[#6B6B6B]">
          <span className="shrink-0 hover:text-[#1F1F1F] cursor-pointer transition-colors" onClick={onBack}>Templates</span>
          <ChevronRight className="h-3 w-3 shrink-0 text-[#C5A572]/60" />
          <span className="text-[#1F1F1F] font-medium truncate max-w-[110px]">{title || 'Untitled'}</span>
        </div>

        <div className="hidden xl:block h-5 w-px shrink-0 bg-[#E7DDD6]" />

        {/* Undo / Redo */}
        <div className="flex shrink-0 items-center gap-0.5">
          <Tip label="Undo (Ctrl+Z)">
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={!canUndo}
              onClick={() => void editor?.undo()}
              aria-label="Undo"
              className="text-[#6B6B6B] hover:text-[#1F1F1F] hover:bg-[#F8F4EF] disabled:opacity-25 rounded-xl"
            >
              <Undo2 className="h-4 w-4" />
            </Button>
          </Tip>

          <Tip label="Redo (Ctrl+Y)">
            <Button
              variant="ghost"
              size="icon-sm"
              disabled={!canRedo}
              onClick={() => void editor?.redo()}
              aria-label="Redo"
              className="text-[#6B6B6B] hover:text-[#1F1F1F] hover:bg-[#F8F4EF] disabled:opacity-25 rounded-xl"
            >
              <Redo2 className="h-4 w-4" />
            </Button>
          </Tip>
        </div>

        <div className="h-5 w-px shrink-0 bg-[#E7DDD6]" />

        {/* Document title (controlled max width, shrinks gracefully on smaller viewports) */}
        <div className="flex min-w-0 flex-1 items-center justify-start xl:justify-center">
          <input
            value={title}
            readOnly={!onTitleChange}
            onChange={(e) => onTitleChange?.(e.target.value)}
            className="w-full min-w-[90px] max-w-[190px] truncate rounded-xl border border-transparent bg-transparent px-2.5 py-1.5 text-left xl:text-center text-[13px] sm:text-[14px] font-semibold text-[#1F1F1F] tracking-tight hover:border-[#E7DDD6] hover:bg-[#F8F4EF] focus:border-[#C5A572] focus:outline-none focus:ring-2 focus:ring-[#C5A572]/20 transition-all"
            aria-label="Design title"
            spellCheck={false}
          />
        </div>
      </div>

      {/* ── Right: save status + preview/shortcuts/share + status/save/download/publish ── */}
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">

        {/* Save status pill */}
        {saveStatus && (
          <div
            title={saveError ? saveError : undefined}
            className="hidden md:flex shrink-0 items-center gap-1.5 rounded-full bg-[#F8F4EF] border border-[#E7DDD6] px-2.5 py-1"
          >
            <span className={`h-2 w-2 shrink-0 rounded-full ${SAVE_DOT[saveStatus]} transition-colors`} />
            <span className="text-[11px] font-medium text-[#6B6B6B] whitespace-nowrap">
              {saveStatus === 'saved' && lastSavedAt
                ? `${SAVE_TEXT.saved} · ${formatSavedTimestamp(lastSavedAt)}`
                : SAVE_TEXT[saveStatus]}
            </span>
            {saveStatus === 'saving' && <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#C5A572]" />}
            {saveStatus === 'saved' && <Check className="h-3 w-3 shrink-0 text-[#4F7A5A]" />}
            {saveStatus === 'offline' && <WifiOff className="h-3 w-3 shrink-0 text-[#8C7B65]" />}
            {(saveStatus === 'error' || saveStatus === 'offline') && onRetrySave && (
              <button
                type="button"
                onClick={onRetrySave}
                className="text-[11px] font-semibold text-[#B35B5B] underline underline-offset-2 hover:text-[#8F3E3E] shrink-0"
              >
                Retry
              </button>
            )}
          </div>
        )}

        <div className="hidden md:block h-5 w-px shrink-0 bg-[#E7DDD6]" />

        {/* Preview */}
        {onPreview && (
          <Tip label="Preview design">
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={onPreview}
              aria-label="Preview design"
              className="shrink-0 text-[#6B6B6B] hover:text-[#1F1F1F] hover:bg-[#F8F4EF] rounded-xl"
            >
              <Monitor className="h-4 w-4" />
            </Button>
          </Tip>
        )}

        {/* Keyboard shortcuts */}
        <Tip label="Keyboard shortcuts">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Keyboard shortcuts"
            className="hidden 2xl:inline-flex shrink-0 text-[#6B6B6B] hover:text-[#1F1F1F] hover:bg-[#F8F4EF] rounded-xl"
          >
            <Keyboard className="h-4 w-4" />
          </Button>
        </Tip>

        {/* Share */}
        <Tip label="Share">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Share"
            className="hidden 2xl:inline-flex shrink-0 text-[#6B6B6B] hover:text-[#1F1F1F] hover:bg-[#F8F4EF] rounded-xl"
          >
            <Share2 className="h-4 w-4" />
          </Button>
        </Tip>

        <div className="h-5 w-px shrink-0 bg-[#E7DDD6]" />

        {/* Published badge, Save, Download, Publish/Unpublish */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2 whitespace-nowrap">{actions}</div>
      </div>
    </header>
  );
});
