'use client';

/**
 * FILE PURPOSE:
 * React hook wrapping SaveController for all Roohae editors.
 *
 * MAIN RESPONSIBILITY:
 * Exposes reactive SaveStatus ('saved' | 'saving' | 'dirty' | 'error' | 'offline'),
 * lastSavedAt, conflict state, manual save, flush-on-exit, online/offline tracking,
 * browser tab suspension/visibility resume, and beforeunload protection cleanly.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/save-controller.ts
 * - apps/admin/src/app/editor/[templateId]/page.tsx
 * - apps/user/src/app/admin/editor/[templateId]/page.tsx
 * - apps/user/src/components/ProjectEditor.tsx
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  SaveController,
  type SaveControllerHandlers,
  type SaveDiagnosticEvent,
  type SavePerformArgs,
  type SavePerformResult,
  type SaveStateSnapshot,
} from './save-controller';

export interface UseEditorSaveManagerOptions {
  documentId?: string;
  documentType?: 'template' | 'project';
  authExpired?: boolean;
  performSave: (args: SavePerformArgs) => Promise<SavePerformResult>;
  syncThumbnail?: (args: { revision: number }) => Promise<void>;
  onDraftBackup?: (seq: number, serverRevision: number | null) => void;
  onDraftClear?: () => void;
  onSuccessMessage?: (message: string) => void;
  onErrorMessage?: (message: string) => void;
  onDiagnostic?: (event: SaveDiagnosticEvent) => void;
  shouldSkipRetry?: (err: unknown) => boolean;
  shouldDeferAutosave?: () => boolean;
  hasPendingUploads?: () => boolean;
  hasFailedUploads?: () => boolean;
  waitForPendingUploads?: () => Promise<void>;
  /** Optional revision sync callback fired when tab visibility restores cleanly. */
  onVisibilityResume?: () => Promise<void> | void;
  debounceMs?: number;
  maxWaitMs?: number;
}

export function useEditorSaveManager(options: UseEditorSaveManagerOptions) {
  const onVisibilityResumeRef = useRef(options.onVisibilityResume);
  onVisibilityResumeRef.current = options.onVisibilityResume;
  const docKey =
    options.documentType && options.documentId
      ? `${options.documentType}:${options.documentId}`
      : undefined;

  const handlers: SaveControllerHandlers = {
    performSave: options.performSave,
    syncThumbnail: options.syncThumbnail,
    onDraftBackup: options.onDraftBackup,
    onDraftClear: options.onDraftClear,
    onSuccessMessage: options.onSuccessMessage,
    onErrorMessage: options.onErrorMessage,
    onDiagnostic: options.onDiagnostic,
    shouldSkipRetry: options.shouldSkipRetry,
    shouldDeferAutosave: options.shouldDeferAutosave,
    hasPendingUploads: options.hasPendingUploads,
    hasFailedUploads: options.hasFailedUploads,
    waitForPendingUploads: options.waitForPendingUploads,
    isOffline: () => typeof navigator !== 'undefined' && navigator.onLine === false,
  };

  const controllerRef = useRef<SaveController | null>(null);
  const docKeyRef = useRef<string | undefined>(docKey);

  if (!controllerRef.current || controllerRef.current.isDisposed() || docKeyRef.current !== docKey) {
    if (controllerRef.current && !controllerRef.current.isDisposed() && docKeyRef.current !== docKey) {
      controllerRef.current.destroy();
    }
    docKeyRef.current = docKey;
    controllerRef.current = new SaveController({
      documentId: options.documentId,
      documentType: options.documentType,
      debounceMs: options.debounceMs,
      maxWaitMs: options.maxWaitMs,
      handlers,
    });
  }
  controllerRef.current.setHandlers(handlers);

  const [snapshot, setSnapshot] = useState<SaveStateSnapshot>(() =>
    controllerRef.current!.getSnapshot(),
  );

  useEffect(() => {
    let controller = controllerRef.current;
    if (!controller || controller.isDisposed()) {
      controller = new SaveController({
        documentId: options.documentId,
        documentType: options.documentType,
        debounceMs: options.debounceMs,
        maxWaitMs: options.maxWaitMs,
        handlers,
      });
      controllerRef.current = controller;
    }
    setSnapshot(controller.getSnapshot());
    const unsubscribe = controller.subscribe(setSnapshot);

    const onOnline = () => {
      controller.setOffline(false);
    };
    const onOffline = () => {
      controller.setOffline(true);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void Promise.resolve(onVisibilityResumeRef.current?.())
          .catch(() => undefined)
          .finally(() => {
            controller.retryIfNeeded();
          });
      }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const current = controller.getSnapshot();
      if (
        current.status === 'dirty' ||
        current.status === 'saving' ||
        current.status === 'offline' ||
        current.localSeq > current.savedSeq
      ) {
        e.preventDefault();
        e.returnValue = '';
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('beforeunload', onBeforeUnload);

    return () => {
      unsubscribe();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('beforeunload', onBeforeUnload);
      controller.destroy();
    };
    // Re-initialize fresh SaveController cleanly when switching document or recovering from StrictMode unmount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docKey]);

  const prevAuthExpiredRef = useRef(Boolean(options.authExpired));
  useEffect(() => {
    const expired = Boolean(options.authExpired);
    if (expired !== prevAuthExpiredRef.current) {
      prevAuthExpiredRef.current = expired;
      controllerRef.current?.setAuthState(expired ? 'recovery' : 'ready');
    }
  }, [options.authExpired]);

  const markDirty = useCallback((editorSeq?: number) => {
    controllerRef.current?.markDirty(editorSeq);
  }, []);

  const syncServerRevision = useCallback(
    (revision: number, opts?: { forceReset?: boolean; updatedAt?: string }) => {
      controllerRef.current?.syncServerRevision(revision, opts);
    },
    [],
  );

  const saveNow = useCallback((opts: { manual?: boolean; withThumbnail?: boolean } = {}) => {
    return controllerRef.current?.flush({
      manual: opts.manual ?? true,
      withThumbnail: opts.withThumbnail ?? true,
    }) ?? Promise.resolve(false);
  }, []);

  const retrySave = useCallback(() => {
    return controllerRef.current?.flush({ manual: true, withThumbnail: true }) ?? Promise.resolve(false);
  }, []);

  const resolveConflictOverwrite = useCallback((latestServerRevision: number) => {
    return controllerRef.current?.resolveConflictOverwrite(latestServerRevision) ?? Promise.resolve(false);
  }, []);

  return {
    ...snapshot,
    markDirty,
    syncServerRevision,
    saveNow,
    retrySave,
    resolveConflictOverwrite,
  };
}
