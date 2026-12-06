'use client';

/**
 * FILE PURPOSE:
 * Central editor workspace layout composing the complete Canva-style editing surface.
 *
 * MAIN RESPONSIBILITY:
 * Houses the top navigation bar, collapsible left tools/asset drawer, interactive center canvas stage,
 * contextual right properties rail, bottom pages navigator, right-click context menu, and global keyboard shortcuts.
 *
 * CONNECTED SYSTEMS:
 * - apps/admin/src/app/editor/[templateId]/page.tsx (Admin template designer root)
 * - apps/user/src/components/ProjectEditor.tsx (Customer project editor root)
 * - packages/editor-sdk/src/react/useRoohaeEditor.ts (canvas lifecycle and reactive state hook)
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DesignDocument, Font } from '@roohae/shared';
import {
  loadFonts,
  useRoohaeEditor,
  type DrawBrushType,
  type EditorMode,
  type GeneratedAssetPurpose,
  type RoohaeEditor,
} from '@roohae/editor-sdk';
import { Skeleton } from '../components/basics';
import { EditorTopBar, type SaveStatus } from './TopBar';
import { EditorLeftSidebar, type AssetBrowserProps, type SidebarSection } from './LeftSidebar';
import { PropertiesPanel } from './PropertiesPanel';
import { PagesBar } from './PagesBar';
import { ContextMenu } from './ContextMenu';
import type { PlaceholderBrowserProps } from './PlaceholdersPanel';

export interface EditorWorkspaceProps {
  mode: EditorMode;
  document: DesignDocument | undefined;
  title: string;
  onTitleChange?: (title: string) => void;
  onRenameTitle?: (title: string) => Promise<void> | void;
  onBack: () => void;
  onPreview?: () => void;
  resolveAsset: (assetId: string) => string | undefined;
  fetchImageBlob?: (url: string) => Promise<Blob>;
  uploadGeneratedAsset?: (
    blob: Blob,
    fileName: string,
    purpose?: GeneratedAssetPurpose,
  ) => Promise<{ id: string; url: string }>;
  /** Called (debounce upstream) whenever the design changes — autosave hook. */
  onDocumentChange?: (seq?: number) => void;
  onReady?: (editor: RoohaeEditor) => void;
  saveStatus?: SaveStatus;
  lastSavedAt?: number | null;
  saveError?: string | null;
  onRetrySave?: () => void;
  topBarActions?: ReactNode;
  sidebarSections: SidebarSection[];
  assetBrowser?: AssetBrowserProps;
  /** User editor: replacement uploads for editable image placeholders. */
  placeholderBrowser?: PlaceholderBrowserProps;
  fonts: Font[];
}

/**
 * The complete Canva-style editing surface, shared by the admin template
 * editor and the user project editor. All canvas behavior flows through the
 * Editor SDK — no Fabric imports anywhere in this tree.
 */
export const EditorWorkspace = memo(function EditorWorkspace(props: EditorWorkspaceProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; isOpen: boolean }>({ x: 0, y: 0, isOpen: false });

  // Draw Toolbar State
  const [activeBrush, setActiveBrush] = useState<DrawBrushType | null>(null);

  const {
    canvasRef,
    editor,
    ready,
    selection,
    layers,
    pages,
    zoom,
    canUndo,
    canRedo,
  } = useRoohaeEditor({
    mode: props.mode,
    document: props.document,
    resolveAsset: props.resolveAsset,
    fetchImageBlob: props.fetchImageBlob,
    uploadGeneratedAsset: props.uploadGeneratedAsset,
    onDocumentChange: props.onDocumentChange,
  });

  // Register uploaded fonts with the browser so the canvas can use them.
  useEffect(() => {
    if (props.fonts.length) void loadFonts(props.fonts);
  }, [props.fonts]);

  // Fit the design into the stage once the editor is live.
  useEffect(() => {
    if (!editor || !ready || !stageRef.current) return;
    const { clientWidth, clientHeight } = stageRef.current;
    editor.zoomToFit(clientWidth, clientHeight);
    props.onReady?.(editor);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, ready]);

  // Sync tool manager state to UI
  useEffect(() => {
    if (!editor) return;
    const updateActiveTool = () => {
      const activeTool = editor.toolManager.getActiveToolId();
      if (activeTool === 'draw') {
        setActiveBrush((prev: DrawBrushType | null) => prev || 'pencil');
      }
    };
  }, [editor]);

  // Keep Fabric's DOM offset synchronized whenever the viewport or canvas stage resizes.
  useEffect(() => {
    if (!editor || !ready || typeof ResizeObserver === 'undefined') return;
    let rafId: number | null = null;
    const syncOffset = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        editor.syncCanvasOffset();
      });
    };
    const observer = new ResizeObserver(syncOffset);
    if (stageRef.current) observer.observe(stageRef.current);
    if (canvasWrapRef.current) observer.observe(canvasWrapRef.current);
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [editor, ready]);

  const placeholders = useMemo(
    () => (editor && ready ? editor.getImagePlaceholders() : []),
    [editor, ready, layers, selection],
  );
  const editableFields = useMemo(
    () => (editor && ready ? editor.getEditableFields() : []),
    [editor, ready, layers, selection],
  );
  const closeContextMenu = useCallback(
    () => setContextMenu((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev)),
    [],
  );

  // KEYBOARD SHORTCUTS:
  // Handles Delete, Undo (Ctrl+Z), Redo (Ctrl+Y), Duplicate (Ctrl+D), Copy (Ctrl+C), Paste (Ctrl+V),
  // Zoom (+ / -), Layer arrangement ([ / ]), Lock (Ctrl+L), and quick brush shortcuts (B, P, M, H, E).
  useEffect(() => {
    if (!editor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) {
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        editor.deleteSelection();
      } else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        void editor.undo();
      } else if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        e.preventDefault();
        void editor.redo();
      } else if (mod && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        void editor.duplicateSelection();
      } else if (mod && e.key.toLowerCase() === 'c') {
        void editor.copy();
      } else if (mod && e.key.toLowerCase() === 'v') {
        void editor.paste();
      } else if (mod && e.key === '=') {
        e.preventDefault();
        editor.zoomIn();
      } else if (mod && e.key === '-') {
        e.preventDefault();
        editor.zoomOut();
      } else if (mod && e.key === ']') {
        e.preventDefault();
        if (e.altKey) editor.bringForward();
        else editor.bringToFront();
      } else if (mod && e.key === '[') {
        e.preventDefault();
        if (e.altKey) editor.sendBackward();
        else editor.sendToBack();
      } else if (mod && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        editor.lock();
      }

      const handleDrawShortcut = (brush: DrawBrushType) => {
        editor.toolManager.activate(`draw-${brush}`);
      };

      if (!mod && e.key.toLowerCase() === 'b') {
        handleDrawShortcut('brush');
      } else if (!mod && e.key.toLowerCase() === 'p') {
        handleDrawShortcut('pencil');
      } else if (!mod && e.key.toLowerCase() === 'm') {
        handleDrawShortcut('marker');
      } else if (!mod && e.key.toLowerCase() === 'h') {
        handleDrawShortcut('highlighter');
      } else if (!mod && e.key.toLowerCase() === 'e') {
        handleDrawShortcut('eraser');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editor]);

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-[#F0EBE3] select-none">
      <EditorTopBar
        title={props.title}
        onTitleChange={props.onTitleChange}
        onRenameTitle={props.onRenameTitle}
        onBack={props.onBack}
        onPreview={props.onPreview}
        editor={editor}
        canUndo={canUndo}
        canRedo={canRedo}
        saveStatus={props.saveStatus}
        lastSavedAt={props.lastSavedAt}
        saveError={props.saveError}
        onRetrySave={props.onRetrySave}
        actions={props.topBarActions}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="relative z-10 h-full shrink-0">
          <EditorLeftSidebar
            editor={editor}
            sections={props.sidebarSections}
            assetBrowser={props.assetBrowser}
            placeholders={placeholders}
            placeholderBrowser={props.placeholderBrowser}
            editableFields={editableFields}
            fonts={props.fonts}
            layers={layers}
            pages={pages}
          />
        </div>

        {/* Canvas stage */}
        <div
          ref={stageRef}
          className="relative min-w-0 flex-1 overflow-auto bg-[#F8F4EF]"
          style={{ 
            display: 'grid', 
            placeItems: 'start center',
            backgroundImage: 'radial-gradient(#D6CFC4 1px, transparent 1px)',
            backgroundSize: '24px 24px'
          }}
        >
          <div className="p-10 relative z-10" onContextMenu={(e) => {
            e.preventDefault();
            if (selection.count > 0) {
              setContextMenu({ x: e.clientX, y: e.clientY, isOpen: true });
            }
          }}>
            {!ready && (
              <div className="absolute inset-10">
                <Skeleton className="h-full w-full" />
              </div>
            )}
            <div ref={canvasWrapRef} className="shadow-float ring-1 ring-slate-900/5 touch-none">
              <canvas ref={canvasRef} />
            </div>
          </div>
        </div>

        {/* Users customize via the Editable panels — no free-form property editing. */}
        {props.mode === 'admin' && (
          <div className="relative z-10 h-full shrink-0">
            <PropertiesPanel
              editor={editor}
              selection={selection}
              fonts={props.fonts}
              isAdmin
              assetBrowser={props.assetBrowser}
            />
          </div>
        )}
      </div>

      <PagesBar
        editor={editor}
        pages={pages}
        zoom={zoom}
        allowPageManagement={props.mode === 'admin'}
      />
      
      <ContextMenu 
        x={contextMenu.x} 
        y={contextMenu.y} 
        isOpen={contextMenu.isOpen} 
        onClose={closeContextMenu} 
        editor={editor}
        selection={selection}
      />
    </div>
  );
});
