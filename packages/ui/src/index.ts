/**
 * FILE PURPOSE:
 * Central entry point and public export barrel for @roohae/ui.
 *
 * MAIN RESPONSIBILITY:
 * Exports editor workspace components, sidebars, properties panels, basic controls,
 * utility functions (cn), and API client factories used across user and admin frontend apps.
 *
 * CONNECTED SYSTEMS:
 * - apps/admin (imports EditorWorkspace, UI primitives, createApiClient)
 * - apps/user (imports EditorWorkspace, UI primitives, createApiClient)
 */

// lib
export { cn } from './lib/cn';
export {
  createApiClient,
  apiErrorMessage,
  unwrap,
  resolveGridFsAssetUrl,
  createAuthenticatedImageFetcher,
  computeUploadTimeoutMs,
  classifyUploadError,
  type UploadErrorCategory,
  type RoohaeApiClient,
  type TokenStore,
} from './lib/api';
export { createAuthStore, type AuthState, type AuthStore } from './lib/auth-store';
export { AppProviders } from './lib/providers';
export {
  saveEditorRecoveryDraft,
  loadEditorRecoveryDraft,
  loadBestRecoveryDraft,
  clearEditorRecoveryDraft,
  evaluateRecoveryDraft,
  useSessionKeepAlive,
  type EditorRecoveryDraft,
  type RecoveryDecision,
  type RecoveryDocumentType,
} from './lib/editor-recovery';
export {
  SaveController,
  type SaveConflictInfo,
  type SaveDiagnosticEvent,
  type SaveLifecycleState,
  type SaveStateSnapshot,
  type SavePerformArgs,
  type SavePerformResult,
  type SaveControllerHandlers,
  type SaveControllerOptions,
} from './lib/save-controller';
export {
  ImageUploadTracker,
  savePendingUploadMeta,
  loadPendingUploadMeta,
  clearPendingUploadMeta,
  type ImageUploadEntry,
  type ImageUploadState,
} from './lib/image-upload-state';
export { useEditorSaveManager, type UseEditorSaveManagerOptions } from './lib/save-manager';
export {
  auditedHardRedirect,
  getNavigationDiagnostics,
  getEditorLifecycleDiagnostics,
  recordNavigationEvent,
  recordEditorLifecycleEvent,
  isEditorPathname,
  type NavigationDiagnosticEvent,
  type EditorLifecycleDiagnostic,
} from './lib/navigation-policy';

// primitives
export * from './components/basics';
export * from './components/overlays';
export * from './components/controls';
export { GridFsThumbnail, type GridFsThumbnailProps } from './components/GridFsThumbnail';
export { RoohaeErrorBoundary, type RoohaeErrorBoundaryProps } from './components/RoohaeErrorBoundary';

// editor
export { EditorWorkspace, type EditorWorkspaceProps } from './editor/EditorWorkspace';
export { PreviewCardDialog, type PreviewCardDialogProps } from './editor/PreviewCardDialog';
export { type SaveStatus } from './editor/TopBar';
export { type AssetBrowserProps, type SidebarSection } from './editor/LeftSidebar';
export {
  PlaceholdersPanel,
  type PlaceholderBrowserProps,
  type GalleryAssetInfo,
} from './editor/PlaceholdersPanel';
export { EditableFieldsPanel } from './editor/EditableFieldsPanel';
export { EditorSkeleton } from './editor/EditorSkeleton';
export { ColorField } from './editor/ColorField';
export {
  SessionRecoveryDialog,
  type SessionRecoveryDialogProps,
} from './editor/SessionRecoveryDialog';
export {
  SaveConflictDialog,
  type SaveConflictDialogProps,
} from './editor/SaveConflictDialog';
export { TemplateVersionHistoryDialog } from './editor/TemplateVersionHistoryDialog';
export {
  RoohaeConfirmDialog,
  RoohaeDeleteDialog,
  RoohaeAlertDialog,
  RoohaeLoadingDialog,
  type RoohaeConfirmDialogProps,
  type RoohaeDeleteDialogProps,
  type RoohaeAlertDialogProps,
  type RoohaeLoadingDialogProps,
  type RoohaeDialogTone,
} from './components/RoohaeDialogs';
export { RoohaeModal } from './components/overlays';
