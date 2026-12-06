/**
 * FILE PURPOSE:
 * Core customization environment for end-users in draft and saved project modes.
 *
 * MAIN RESPONSIBILITY:
 * 1. DRAFT MODE (/design/[templateId]): Temporary session loaded from published master template.
 *    Autosave is disabled until first manual Save creates the project.
 * 2. SAVED MODE (/editor/[projectId]): Loaded from user's personal project copy.
 *    Autosave continuously syncs mutations to API every 4 seconds.
 *
 * CONNECTED SYSTEMS:
 * - apps/user/src/app/design/[templateId]/page.tsx
 * - apps/user/src/app/editor/[projectId]/page.tsx
 * - packages/ui (EditorWorkspace)
 * - packages/editor-sdk (RoohaeEditor, ExportService, loadFonts)
 */

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Download, RefreshCw, Save } from 'lucide-react';
import { toast } from 'sonner';
import {
  collectAssetIds,
  EXPORT_FORMATS,
  formatDefaultProjectTitle,
  type ExportFormat,
  type Project,
} from '@roohae/shared';
import {
  ExportService,
  loadFonts,
  resolvePreviewPair,
  togglePreviewFlip,
  type PreviewPairState,
  type RoohaeEditor,
} from '@roohae/editor-sdk';
import {
  apiErrorMessage,
  Button,
  clearEditorRecoveryDraft,
  clearPendingUploadMeta,
  createAuthenticatedImageFetcher,
  Dialog,
  DialogContent,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EditorSkeleton,
  EditorWorkspace,
  evaluateRecoveryDraft,
  ImageUploadTracker,
  loadBestRecoveryDraft,
  loadPendingUploadMeta,
  PreviewCardDialog,
  recordEditorLifecycleEvent,
  resolveGridFsAssetUrl,
  RoohaeConfirmDialog,
  RoohaeErrorBoundary,
  SaveConflictDialog,
  saveEditorRecoveryDraft,
  savePendingUploadMeta,
  SessionRecoveryDialog,
  type EditorRecoveryDraft,
  useEditorSaveManager,
  useSessionKeepAlive,
} from '@roohae/ui';
import { api, API_BASE_URL, useAuthStore } from '@/lib/api';
import {
  useCreateProject,
  useFonts,
  useProject,
  useRenameProject,
  useResolveAssets,
  useSaveProject,
  useSyncProjectThumbnail,
  useSyncProjectToLatest,
  useMergeProjectTemplateUpdate,
  useTemplate,
  useUploadGeneratedAsset,
  useUploadReplacement,
} from '@/lib/queries';

const USER_SIDEBAR_SECTIONS = ['placeholders', 'fields'] as const;
const SIDEBAR_SECTIONS = [...USER_SIDEBAR_SECTIONS];

export function ProjectEditor({
  initialProjectId,
  templateId,
}: {
  initialProjectId?: string;
  templateId?: string;
}) {
  const router = useRouter();

  const [projectId, setProjectId] = useState(initialProjectId);
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const draftClientRequestIdRef = useRef(
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `req-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const editorSessionIdRef = useRef(`ed_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`);
  useEffect(() => {
    const route = typeof window !== 'undefined' ? window.location.pathname : '';
    recordEditorLifecycleEvent({
      sessionId: editorSessionIdRef.current,
      event: 'editor_mount',
      route,
      documentId: initialProjectId ?? templateId,
    });
    return () => {
      recordEditorLifecycleEvent({
        sessionId: editorSessionIdRef.current,
        event: 'editor_unmount',
        route: typeof window !== 'undefined' ? window.location.pathname : route,
        documentId: projectIdRef.current ?? templateId,
      });
    };
    // Intentionally run once per ProjectEditor mount/unmount lifecycle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const { user, sessionExpired, setSession, clear } = useAuthStore();
  useSessionKeepAlive(api, !sessionExpired);

  const {
    data: project,
    isLoading: projectLoading,
    isFetchedAfterMount: projectFetched,
    refetch: refetchProject,
  } = useProject(projectId);
  // Draft sessions load the published template instead.
  const { data: template, isLoading: templateLoading, refetch: refetchTemplate } = useTemplate(
    projectId ? undefined : templateId,
  );
  const { data: fonts } = useFonts();
  const createMutation = useCreateProject();
  const saveMutation = useSaveProject(projectId);
  const syncThumbnailMutation = useSyncProjectThumbnail(projectId);
  const syncProjectMutation = useSyncProjectToLatest(projectId);
  const mergeProjectMutation = useMergeProjectTemplateUpdate(projectId);
  const renameMutation = useRenameProject(projectId);
  const uploadReplacementMutation = useUploadReplacement();
  const uploadGeneratedMutation = useUploadGeneratedAsset();

  const rawSourceDoc = project?.document ?? template?.document;
  const recoveryKey = projectId ?? (templateId ? `draft:${templateId}` : '');
  const [recoveredDraft, setRecoveredDraft] = useState<EditorRecoveryDraft | null>(null);
  const [draftChecked, setDraftChecked] = useState(!recoveryKey);

  useEffect(() => {
    if (!recoveryKey) {
      setDraftChecked(true);
      return;
    }
    let cancelled = false;
    void loadBestRecoveryDraft(recoveryKey).then((draft) => {
      if (!cancelled) {
        setRecoveredDraft(draft);
        setDraftChecked(true);
        const pendingUploads = loadPendingUploadMeta(recoveryKey);
        if (pendingUploads.length > 0) {
          toast.warning(
            `${pendingUploads.length} image upload${pendingUploads.length > 1 ? 's were' : ' was'} interrupted before saving — please re-upload if needed.`,
          );
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [recoveryKey]);

  // Never flip serverDataReady back to false once initial data has arrived
  // (e.g. when setProjectId(created.id) transitions a draft session to a saved project).
  const serverDataReadyNow = initialProjectId
    ? projectFetched
    : projectId
      ? Boolean(project || template)
      : Boolean(template);
  const serverDataReadyOnceRef = useRef(false);
  if (serverDataReadyNow) serverDataReadyOnceRef.current = true;
  const serverDataReady = serverDataReadyOnceRef.current;
  const recoveryDecision = useMemo(() => {
    if (!recoveredDraft || !draftChecked || !serverDataReady) return 'none';
    if (projectId && !project) return 'none';
    if (!projectId && !template) return 'none';
    const authoritativeDoc = project?.document ?? template?.document;
    if (
      authoritativeDoc &&
      recoveredDraft.document.pages.length !== authoritativeDoc.pages.length
    ) {
      return 'conflict';
    }
    return evaluateRecoveryDraft(
      recoveredDraft,
      project?.updatedAt ?? template?.updatedAt,
      project?.revision ?? template?.revision,
    );
  }, [recoveredDraft, draftChecked, serverDataReady, projectId, project, template]);
  const useRecovered = recoveryDecision === 'restore';
  const resolvedInitialDoc = useRecovered ? recoveredDraft!.document : rawSourceDoc;
  const initialDocRef = useRef(resolvedInitialDoc);
  if (serverDataReady && draftChecked && resolvedInitialDoc && !initialDocRef.current) {
    initialDocRef.current = resolvedInitialDoc;
  }
  const sourceDoc = initialDocRef.current;
  const sourceTitle =
    (useRecovered ? recoveredDraft!.title : undefined) ??
    project?.title ??
    (template?.title ? formatDefaultProjectTitle(template.title) : '');

  /* ------------------------------------------------ readiness gate */

  const assetIds = useMemo(() => (sourceDoc ? collectAssetIds(sourceDoc) : []), [sourceDoc]);
  const { data: resolvedAssets } = useResolveAssets(assetIds, {
    projectId,
    templateId: projectId ? undefined : templateId,
  });

  // Register document-used fonts BEFORE the canvas mounts (unblocking fast startup),
  // then warm remaining library fonts in the background.
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    if (!fonts || !sourceDoc) return;
    let cancelled = false;
    const usedFamilies = new Set<string>();
    for (const page of sourceDoc.pages) {
      for (const obj of page.objects) {
        if (typeof obj.fontFamily === 'string' && obj.fontFamily) {
          usedFamilies.add(obj.fontFamily);
        }
      }
    }
    const criticalFonts = fonts.filter((f) => usedFamilies.has(f.family));
    const backgroundFonts = fonts.filter((f) => !usedFamilies.has(f.family));
    void loadFonts(criticalFonts).finally(() => {
      if (!cancelled) setFontsReady(true);
      if (!cancelled && backgroundFonts.length > 0) {
        void loadFonts(backgroundFonts);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [fonts, sourceDoc]);

  // Never flip ready back to false after initial mount when new uploaded assets get saved.
  const assetsReadyNow = assetIds.length === 0 || Boolean(resolvedAssets);
  const assetsReadyOnceRef = useRef(false);
  if (assetsReadyNow) assetsReadyOnceRef.current = true;
  const ready =
    Boolean(sourceDoc) &&
    serverDataReady &&
    fontsReady &&
    draftChecked &&
    assetsReadyOnceRef.current;

  /* ------------------------------------------------ asset resolution */

  const uploadedRef = useRef(new Map<string, string>());
  const assetMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const asset of resolvedAssets ?? []) map.set(asset.id, asset.url);
    return map;
  }, [resolvedAssets]);
  const assetMapRef = useRef(assetMap);
  assetMapRef.current = assetMap;
  const fetchImageBlob = useMemo(
    () => createAuthenticatedImageFetcher(api, API_BASE_URL),
    [],
  );

  const resolveAsset = useCallback((id: string) => {
    const raw = assetMapRef.current.get(id) ?? uploadedRef.current.get(id) ?? id;
    return raw ? resolveGridFsAssetUrl(API_BASE_URL, raw) : undefined;
  }, []);

  const galleryMap = useMemo(() => {
    const map = new Map<string, { id: string; url: string; thumbUrl?: string; name?: string }>();
    for (const asset of resolvedAssets ?? []) {
      map.set(asset.id, {
        id: asset.id,
        url: asset.url,
        thumbUrl: asset.variants.find((v) => v.name === 'thumbnail')?.url,
        name: asset.originalName,
      });
    }
    return map;
  }, [resolvedAssets]);
  const galleryMapRef = useRef(galleryMap);
  galleryMapRef.current = galleryMap;

  /* ------------------------------------------------ save & autosave */

  const editorRef = useRef<RoohaeEditor | null>(null);
  const [title, setTitle] = useState('');
  const initializedRef = useRef(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewPair, setPreviewPair] = useState<PreviewPairState | null>(null);
  const [previewInitialUrl, setPreviewInitialUrl] = useState<string | null>(null);
  const [previewPairedUrl, setPreviewPairedUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewSessionRef = useRef(0);
  const [exporting, setExporting] = useState(false);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [templateUpdatePrompt, setTemplateUpdatePrompt] = useState<{
    versionNumber: number;
    versionId?: string;
    publishedAt?: string;
    thumbnailUrl?: string;
    templateId?: string;
    mode?: 'replace' | 'merge';
    mergeSummary?: {
      addedObjects: number;
      removedObjects: number;
      updatedObjects: number;
      preservedCustomizations: number;
      addedPages: number;
      removedPages: number;
    };
  } | null>(null);
  const [reviewUpdateOpen, setReviewUpdateOpen] = useState(false);
  const [applyingTemplateUpdate, setApplyingTemplateUpdate] = useState(false);
  const dismissedTemplateVersionRef = useRef<number | null>(null);
  const notifiedCustomizedVersionRef = useRef<number | null>(null);
  const isSyncingTemplateRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const uploadTrackerRef = useRef<ImageUploadTracker | null>(null);
  if (!uploadTrackerRef.current) {
    uploadTrackerRef.current = new ImageUploadTracker();
  }
  useEffect(() => () => uploadTrackerRef.current?.dispose(), []);
  useEffect(() => {
    const tracker = uploadTrackerRef.current;
    if (!tracker || !recoveryKey) return;
    return tracker.subscribe((entries) => {
      savePendingUploadMeta(recoveryKey, entries);
    });
  }, [recoveryKey]);
  const activeTemplateVersionRef = useRef<number | undefined>(
    project?.sourceTemplateVersionNumber ?? template?.publishedVersionNumber,
  );
  const activeTemplateVersionIdRef = useRef<string | undefined>(
    project?.sourceTemplateVersionId ?? template?.publishedVersionId,
  );
  if (project?.sourceTemplateVersionNumber !== undefined) {
    activeTemplateVersionRef.current = project.sourceTemplateVersionNumber;
  } else if (template?.publishedVersionNumber !== undefined && activeTemplateVersionRef.current === undefined) {
    activeTemplateVersionRef.current = template.publishedVersionNumber;
  }
  if (project?.sourceTemplateVersionId !== undefined) {
    activeTemplateVersionIdRef.current = project.sourceTemplateVersionId;
  } else if (template?.publishedVersionId !== undefined && activeTemplateVersionIdRef.current === undefined) {
    activeTemplateVersionIdRef.current = template.publishedVersionId;
  }

  const titleRef = useRef(title);
  titleRef.current = title;
  const templateIdRef = useRef(templateId);
  templateIdRef.current = templateId;
  const recoveryKeyRef = useRef(recoveryKey);
  recoveryKeyRef.current = recoveryKey;

  const prefetchDocumentAssets = useCallback(async (doc: NonNullable<typeof sourceDoc>) => {
    const ids = collectAssetIds(doc).filter(
      (id) => !assetMapRef.current.has(id) && !uploadedRef.current.has(id),
    );
    if (ids.length === 0) return;
    const res = await api.post<{ data: Array<{ id: string; url: string }> }>('/assets/resolve', {
      ids,
    });
    for (const asset of res.data.data ?? []) {
      uploadedRef.current.set(asset.id, asset.url);
    }
  }, []);

  const {
    status: saveStatus,
    hasUnsavedChanges,
    serverRevision,
    lastSavedAt,
    lastError,
    conflict,
    markDirty,
    syncServerRevision,
    saveNow,
    retrySave,
    resolveConflictOverwrite,
  } = useEditorSaveManager({
    documentId: initialProjectId ?? templateId,
    documentType: initialProjectId ? 'project' : 'template',
    authExpired: sessionExpired,
    performSave: async ({ expectedRevision, manual }) => {
      const editor = editorRef.current;
      if (!editor) throw new Error('Editor is not ready');
      editor.flushPendingCommit();
      const docSnapshot = editor.getDocument();
      uploadTrackerRef.current?.markSavingDesign();

      if (!projectIdRef.current) {
        const created = await createMutation.mutateAsync({
          templateId: templateIdRef.current!,
          ...(activeTemplateVersionIdRef.current
            ? { sourceTemplateVersionId: activeTemplateVersionIdRef.current }
            : {}),
          title: titleRef.current || undefined,
          clientRequestId: draftClientRequestIdRef.current,
          document: docSnapshot,
          thumbnail: editor.getThumbnail(),
        });
        projectIdRef.current = created.id;
        setProjectId(created.id);
        window.history.replaceState(window.history.state, '', `/editor/${created.id}`);
        recordEditorLifecycleEvent({
          sessionId: editorSessionIdRef.current,
          event: 'project_created',
          route: `/editor/${created.id}`,
          documentId: created.id,
          serverRevision: created.revision ?? 0,
        });
        if (manual) {
          toast.success('Saved — your design is now in My Designs');
        }
        uploadTrackerRef.current?.markAllAttachedPersisted();
        return { revision: created.revision ?? 0, updatedAt: created.updatedAt };
      }

      const saved = await saveMutation.mutateAsync({
        projectId: projectIdRef.current,
        title: titleRef.current || undefined,
        document: docSnapshot,
        ...(expectedRevision !== null ? { expectedRevision } : {}),
      });
      uploadTrackerRef.current?.markAllAttachedPersisted();
      return { revision: saved.revision ?? 0, updatedAt: saved.updatedAt };
    },
    syncThumbnail: async ({ revision }) => {
      const editor = editorRef.current;
      if (!editor || !projectIdRef.current) return;
      await syncThumbnailMutation.mutateAsync({
        projectId: projectIdRef.current,
        revision,
        thumbnail: editor.getThumbnail(),
      });
    },
    onDraftBackup: (seq, rev) => {
      const editor = editorRef.current;
      if (!editor || !recoveryKeyRef.current) return;
      const doc = editor.getDocument();
      saveEditorRecoveryDraft(recoveryKeyRef.current, {
        documentId: projectIdRef.current ?? templateIdRef.current,
        documentType: projectIdRef.current ? 'project' : 'draft',
        localRevision: seq,
        assetIds: collectAssetIds(doc),
        title: titleRef.current,
        document: doc,
        savedAt: Date.now(),
        baseRevision: rev ?? project?.revision,
      });
      if (uploadTrackerRef.current) {
        savePendingUploadMeta(recoveryKeyRef.current, uploadTrackerRef.current.getAll());
      }
    },
    onDraftClear: () => {
      if (recoveryKeyRef.current) {
        clearEditorRecoveryDraft(recoveryKeyRef.current);
        clearPendingUploadMeta(recoveryKeyRef.current);
      }
    },
    onSuccessMessage: () => {
      if (projectIdRef.current) toast.success('Design saved');
    },
    onErrorMessage: (msg) => toast.error(msg),
    shouldSkipRetry: () => useAuthStore.getState().sessionExpired,
    shouldDeferAutosave: () => Boolean(editorRef.current?.isActivelyTransforming()),
    hasPendingUploads: () =>
      Boolean(
        uploadTrackerRef.current?.hasPendingUploads() || editorRef.current?.hasPendingMediaUploads(),
      ),
    hasFailedUploads: () => Boolean(uploadTrackerRef.current?.hasFailedUploads()),
    waitForPendingUploads: async () => {
      await Promise.all([
        uploadTrackerRef.current?.waitForPendingUploads() ?? Promise.resolve(),
        editorRef.current?.waitForPendingMediaUploads() ?? Promise.resolve(),
      ]);
    },
    onVisibilityResume: async () => {
      await api.ensureFreshAccessToken().catch(() => undefined);
      if (!projectIdRef.current) return;
      const res = await refetchProject();
      const latest = res.data;
      if (
        latest &&
        !syncInFlightRef.current &&
        serverRevision !== null &&
        (latest.revision ?? 0) > serverRevision &&
        !hasUnsavedChanges &&
        editorRef.current
      ) {
        await prefetchDocumentAssets(latest.document);
        isSyncingTemplateRef.current = true;
        try {
          await editorRef.current.replaceDocument(latest.document, { markDirty: false });
        } finally {
          isSyncingTemplateRef.current = false;
        }
        setTitle(latest.title);
        syncServerRevision(latest.revision ?? 0, { forceReset: true, updatedAt: latest.updatedAt });
        activeTemplateVersionRef.current = latest.sourceTemplateVersionNumber;
        activeTemplateVersionIdRef.current = latest.sourceTemplateVersionId;
      }
    },
  });

  useEffect(() => {
    if (!sourceDoc || !draftChecked || initializedRef.current) return;
    initializedRef.current = true;
    setTitle(sourceTitle);
    if (project) {
      syncServerRevision(project.revision ?? 0, { updatedAt: project.updatedAt });
    }
    if (recoveryDecision === 'restore') {
      const hasUnresolvedMedia = sourceDoc.pages.some((p) =>
        p.objects.some(
          (o) =>
            typeof o.assetId === 'string' &&
            (o.assetId.startsWith('blob:') || o.assetId.startsWith('data:')),
        ),
      );
      markDirty();
      if (hasUnresolvedMedia) {
        toast.warning(
          'Restored local recovery draft — one or more images still need to be re-uploaded before saving.',
        );
      } else {
        toast.info('Restored unsaved changes from local recovery — saving to server...');
      }
    } else if (recoveryDecision === 'conflict' && recoveryKey) {
      clearEditorRecoveryDraft(recoveryKey);
      toast.warning('Newer server version detected; loaded latest saved design.');
    }
  }, [
    sourceDoc,
    draftChecked,
    sourceTitle,
    project,
    recoveryDecision,
    recoveryKey,
    syncServerRevision,
    markDirty,
  ]);

  const applyLatestTemplateVersion = useCallback(
    async (opts?: { expectedSourceVersionId?: string; expectedRevision?: number }) => {
      const editor = editorRef.current;
      if (!editor || syncInFlightRef.current) return;
      syncInFlightRef.current = true;
      setApplyingTemplateUpdate(true);
      const toastId = toast.loading('New version available — Updating your template...');
      try {
        if (projectIdRef.current) {
          if (templateUpdatePrompt?.mode === 'merge') {
            const merged = await mergeProjectMutation.mutateAsync({
              projectId: projectIdRef.current,
              expectedRevision: opts?.expectedRevision ?? serverRevisionRef.current ?? undefined,
            });
            await prefetchDocumentAssets(merged.project.document);
            isSyncingTemplateRef.current = true;
            try {
              await editor.replaceDocument(merged.project.document, { markDirty: false });
            } finally {
              isSyncingTemplateRef.current = false;
            }
            setTitle(merged.project.title);
            syncServerRevision(merged.project.revision ?? 0, {
              forceReset: true,
              updatedAt: merged.project.updatedAt,
            });
            activeTemplateVersionRef.current = merged.project.sourceTemplateVersionNumber;
            activeTemplateVersionIdRef.current = merged.project.sourceTemplateVersionId;
            if (recoveryKeyRef.current) clearEditorRecoveryDraft(recoveryKeyRef.current);
            toast.success(
              `Applied template updates (preserved ${merged.summary.preservedCustomizations} customized item${merged.summary.preservedCustomizations === 1 ? '' : 's'})`,
              { id: toastId },
            );
          } else {
            const updated = await syncProjectMutation.mutateAsync({
              projectId: projectIdRef.current,
              expectedSourceVersionId: opts?.expectedSourceVersionId,
              expectedRevision: opts?.expectedRevision,
            });
            await prefetchDocumentAssets(updated.document);
            isSyncingTemplateRef.current = true;
            try {
              await editor.replaceDocument(updated.document, { markDirty: false });
            } finally {
              isSyncingTemplateRef.current = false;
            }
            setTitle(updated.title);
            syncServerRevision(updated.revision ?? 0, {
              forceReset: true,
              updatedAt: updated.updatedAt,
            });
            activeTemplateVersionRef.current = updated.sourceTemplateVersionNumber;
            activeTemplateVersionIdRef.current = updated.sourceTemplateVersionId;
            if (recoveryKeyRef.current) clearEditorRecoveryDraft(recoveryKeyRef.current);
            toast.success('Template updated successfully', { id: toastId });
          }
        } else if (templateIdRef.current) {
          const res = await refetchTemplate();
          const latestTpl = res.data;
          if (latestTpl) {
            await prefetchDocumentAssets(latestTpl.document);
            isSyncingTemplateRef.current = true;
            try {
              await editor.replaceDocument(latestTpl.document, { markDirty: false });
            } finally {
              isSyncingTemplateRef.current = false;
            }
            activeTemplateVersionRef.current = latestTpl.publishedVersionNumber;
            activeTemplateVersionIdRef.current = latestTpl.publishedVersionId;
            if (recoveryKeyRef.current) clearEditorRecoveryDraft(recoveryKeyRef.current);
            toast.success('Template updated successfully', { id: toastId });
          } else {
            toast.dismiss(toastId);
          }
        }
        setTemplateUpdatePrompt(null);
        setReviewUpdateOpen(false);
      } catch (err) {
        toast.error(apiErrorMessage(err), { id: toastId });
      } finally {
        syncInFlightRef.current = false;
        setApplyingTemplateUpdate(false);
      }
    },
    [syncProjectMutation, mergeProjectMutation, templateUpdatePrompt?.mode, syncServerRevision, refetchTemplate, prefetchDocumentAssets],
  );

  const hasUnsavedChangesRef = useRef(hasUnsavedChanges);
  hasUnsavedChangesRef.current = hasUnsavedChanges;
  const saveStatusRef = useRef(saveStatus);
  saveStatusRef.current = saveStatus;
  const serverRevisionRef = useRef(serverRevision);
  serverRevisionRef.current = serverRevision;
  const applyLatestTemplateVersionRef = useRef(applyLatestTemplateVersion);
  applyLatestTemplateVersionRef.current = applyLatestTemplateVersion;

  useEffect(() => {
    if (!ready || sessionExpired) return;
    let cancelled = false;

    const checkForTemplateUpdate = async () => {
      if (cancelled || document.visibilityState !== 'visible') return;
      if (syncInFlightRef.current || saveStatusRef.current === 'saving') return;
      if (editorRef.current?.isActivelyTransforming()) return;

      try {
        if (projectIdRef.current) {
          const res = await api.get<{
            data: {
              state: 'untouched' | 'customized' | 'legacy';
              projectRevision: number;
              templateId: string;
              isUserCustomized: boolean;
              hasNewerTemplateVersion: boolean;
              canAutoSync: boolean;
              sourceTemplateVersionId?: string;
              latestPublishedVersionId?: string;
              latestPublishedVersionNumber: number;
              latestPublishedAt?: string;
              latestThumbnailUrl?: string;
            };
          }>(`/projects/${projectIdRef.current}/sync-status`);
          const status = res.data.data;
          if (cancelled || !status.hasNewerTemplateVersion) return;

          // STATE C / D: Customized or legacy projects are NEVER overwritten automatically.
          if (status.state === 'customized' || status.state === 'legacy' || status.isUserCustomized) {
            if (notifiedCustomizedVersionRef.current !== status.latestPublishedVersionNumber) {
              notifiedCustomizedVersionRef.current = status.latestPublishedVersionNumber;
              const canSafeMerge = status.state === 'customized' && !hasUnsavedChangesRef.current;
              toast.info(
                `New base template v${status.latestPublishedVersionNumber} is available — your personal design remains unchanged.`,
                {
                  action: canSafeMerge
                    ? {
                        label: 'Review & Apply Updates',
                        onClick: async () => {
                          try {
                            const previewRes = await api.get<{
                              data: {
                                latestPublishedVersionNumber: number;
                                summary: {
                                  addedObjects: number;
                                  removedObjects: number;
                                  updatedObjects: number;
                                  preservedCustomizations: number;
                                  addedPages: number;
                                  removedPages: number;
                                };
                              };
                            }>(`/projects/${projectIdRef.current}/merge-preview`);
                            setTemplateUpdatePrompt({
                              versionNumber: previewRes.data.data.latestPublishedVersionNumber,
                              versionId: status.latestPublishedVersionId,
                              publishedAt: status.latestPublishedAt,
                              thumbnailUrl: status.latestThumbnailUrl,
                              templateId: status.templateId,
                              mode: 'merge',
                              mergeSummary: previewRes.data.data.summary,
                            });
                            setReviewUpdateOpen(true);
                          } catch (err) {
                            toast.error(apiErrorMessage(err));
                          }
                        },
                      }
                    : {
                        label: 'New Copy',
                        onClick: () => window.open(`/design/${status.templateId}`, '_blank', 'noopener'),
                      },
                },
              );
            }
            return;
          }

          // STATE A: Untouched & clean -> automatic synchronization without page reload.
          if (
            status.state === 'untouched' &&
            status.canAutoSync &&
            !hasUnsavedChangesRef.current &&
            saveStatusRef.current === 'saved'
          ) {
            await applyLatestTemplateVersionRef.current({
              expectedSourceVersionId: status.sourceTemplateVersionId,
              expectedRevision: status.projectRevision,
            });
            return;
          }

          // STATE B: Dirty / Unsaved -> preserve live canvas & queue, offer review.
          if (
            status.canAutoSync &&
            dismissedTemplateVersionRef.current !== status.latestPublishedVersionNumber
          ) {
            if (recoveryKeyRef.current && editorRef.current) {
              void saveEditorRecoveryDraft(recoveryKeyRef.current, {
                documentId: projectIdRef.current,
                documentType: 'project',
                title: titleRef.current,
                document: editorRef.current.getDocument(),
                baseRevision: serverRevisionRef.current ?? 0,
                savedAt: Date.now(),
              });
            }
            setTemplateUpdatePrompt({
              versionNumber: status.latestPublishedVersionNumber,
              versionId: status.latestPublishedVersionId,
              publishedAt: status.latestPublishedAt,
              thumbnailUrl: status.latestThumbnailUrl,
              templateId: status.templateId,
            });
          }
        } else if (templateIdRef.current) {
          const res = await api.get<{
            data: {
              templateId: string;
              publishedVersionId?: string;
              publishedVersionNumber: number;
              publishedAt?: string;
              thumbnailUrl?: string;
            };
          }>(`/templates/${templateIdRef.current}/published-version`);
          const info = res.data.data;
          const latestVer = info.publishedVersionNumber;
          const currentVer = activeTemplateVersionRef.current ?? 1;
          if (cancelled || latestVer <= currentVer) return;

          if (!hasUnsavedChangesRef.current && saveStatusRef.current === 'saved') {
            await applyLatestTemplateVersionRef.current();
          } else if (dismissedTemplateVersionRef.current !== latestVer) {
            if (recoveryKeyRef.current && editorRef.current) {
              void saveEditorRecoveryDraft(recoveryKeyRef.current, {
                documentId: templateIdRef.current,
                documentType: 'template',
                title: titleRef.current,
                document: editorRef.current.getDocument(),
                baseRevision: 0,
                savedAt: Date.now(),
              });
            }
            setTemplateUpdatePrompt({
              versionNumber: latestVer,
              versionId: info.publishedVersionId,
              publishedAt: info.publishedAt,
              thumbnailUrl: info.thumbnailUrl,
              templateId: info.templateId,
            });
          }
        }
      } catch {
        // Silent background check; resumes automatically on next poll, focus, or reconnect.
      }
    };

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') void checkForTemplateUpdate();
    };
    const onOnline = () => void checkForTemplateUpdate();

    const timer = window.setInterval(() => {
      void checkForTemplateUpdate();
    }, 20000);
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [ready, sessionExpired]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveNow({ manual: true, withThumbnail: true });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [saveNow]);

  async function handleBack() {
    if (
      hasUnsavedChanges ||
      saveStatus === 'dirty' ||
      saveStatus === 'saving' ||
      saveStatus === 'error' ||
      saveStatus === 'offline'
    ) {
      const ok = await saveNow({ manual: true, withThumbnail: true });
      if (!ok) return;
    }
    router.push(projectIdRef.current ? '/projects' : '/dashboard');
  }

  async function handleReloadLatest() {
    setResolvingConflict(true);
    try {
      const res = await refetchProject();
      const latest: Project | undefined = res.data;
      if (!latest || !editorRef.current) return;
      await editorRef.current.replaceDocument(latest.document, { markDirty: false });
      setTitle(latest.title);
      syncServerRevision(latest.revision ?? 0, { forceReset: true, updatedAt: latest.updatedAt });
      toast.success('Loaded latest server version');
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setResolvingConflict(false);
    }
  }

  async function handleOverwriteMine() {
    setResolvingConflict(true);
    try {
      const res = await refetchProject();
      const latestRev = res.data?.revision ?? conflict?.serverRevision ?? 0;
      await resolveConflictOverwrite(latestRev);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setResolvingConflict(false);
    }
  }

  /* ------------------------------------------------ preview & export */

  async function openPreview() {
    const editor = editorRef.current;
    if (!editor) return;
    editor.flushPendingCommit();
    const doc = editor.getDocument();
    const activePageId = editor.getActivePageId();
    const pair = resolvePreviewPair(doc.pages, activePageId);
    if (!pair) return;

    const reqId = ++previewSessionRef.current;
    setPreviewPair(pair);
    setPreviewInitialUrl(null);
    setPreviewPairedUrl(null);
    setPreviewLoading(true);
    setPreviewOpen(true);

    try {
      const exporter = new ExportService(resolveAsset, fetchImageBlob);
      const initialIndex = doc.pages.findIndex((p) => p.id === pair.initialPageId);
      const pairedIndex = pair.pairedPageId
        ? doc.pages.findIndex((p) => p.id === pair.pairedPageId)
        : -1;
      const [initialUrl, pairedUrl] = await Promise.all([
        initialIndex >= 0 ? exporter.preview(doc, initialIndex) : Promise.resolve(null),
        pairedIndex >= 0 ? exporter.preview(doc, pairedIndex) : Promise.resolve(null),
      ]);
      if (previewSessionRef.current !== reqId) return;
      setPreviewInitialUrl(initialUrl);
      setPreviewPairedUrl(pairedUrl);
    } finally {
      if (previewSessionRef.current === reqId) {
        setPreviewLoading(false);
      }
    }
  }

  function handlePreviewOpenChange(nextOpen: boolean) {
    setPreviewOpen(nextOpen);
    if (!nextOpen) {
      previewSessionRef.current += 1;
      setPreviewPair(null);
      setPreviewInitialUrl(null);
      setPreviewPairedUrl(null);
      setPreviewLoading(false);
    }
  }

  async function download(format: ExportFormat, scale?: number) {
    const editor = editorRef.current;
    if (!editor) return;
    setExporting(true);
    try {
      if (projectIdRef.current || saveStatus === 'dirty') {
        await saveNow({ manual: true, withThumbnail: true });
      }
      const exporter = new ExportService(resolveAsset, fetchImageBlob);
      await exporter.export(editor.getDocument(), {
        format,
        scale,
        fileName: (titleRef.current || 'design').replace(/[^\w-]+/g, '-').toLowerCase(),
      });
      toast.success(`Exported as ${format.toUpperCase()}`);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setExporting(false);
    }
  }

  const handleTitleChange = useCallback(
    (t: string) => {
      setTitle(t);
      titleRef.current = t;
      markDirty();
    },
    [markDirty],
  );

  const handleRenameTitle = useCallback(
    async (nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed) return;
      if (!projectIdRef.current) {
        setTitle(trimmed);
        titleRef.current = trimmed;
        markDirty();
        toast.success('Design name updated');
        return;
      }
      try {
        const updated = await renameMutation.mutateAsync({
          projectId: projectIdRef.current,
          title: trimmed,
          ...(serverRevision !== null ? { expectedRevision: serverRevision } : {}),
        });
        setTitle(updated.title);
        titleRef.current = updated.title;
        syncServerRevision(updated.revision ?? 0, {
          forceReset: true,
          updatedAt: updated.updatedAt,
        });
        toast.success('Design renamed');
      } catch (err) {
        toast.error(apiErrorMessage(err));
        throw err;
      }
    },
    [markDirty, renameMutation, serverRevision, syncServerRevision],
  );

  const handleDocumentChange = useCallback(
    (seq?: number) => {
      if (isSyncingTemplateRef.current) return;
      markDirty(seq);
    },
    [markDirty],
  );

  const handleEditorReady = useCallback((editor: RoohaeEditor) => {
    editorRef.current = editor;
  }, []);

  const handleRetrySave = useCallback(() => {
    void retrySave();
  }, [retrySave]);

  const handleUploadGeneratedAsset = useCallback(
    async (
      blob: Blob,
      fileName: string,
      purpose?: 'background-removal' | 'signature' | 'generated',
    ) => {
      const asset = await uploadGeneratedMutation.mutateAsync({
        blob,
        fileName,
        purpose,
        projectId: projectIdRef.current,
        templateId: templateIdRef.current,
      });
      uploadedRef.current.set(asset.id, asset.url);
      return { id: asset.id, url: asset.url };
    },
    [uploadGeneratedMutation],
  );

  const placeholderBrowser = useMemo(
    () => ({
      uploadReplacement: async (
        file: File,
        options?: {
          operationId?: string;
          onProgress?: (loadedBytes: number, totalBytes?: number) => void;
        },
      ) => {
        const assets = await uploadReplacementMutation.mutateAsync({
          file,
          operationId: options?.operationId,
          onProgress: options?.onProgress,
        });
        for (const asset of assets) uploadedRef.current.set(asset.id, asset.url);
        const first = assets[0]!;
        if (assets.length > 1) {
          toast.info(`Uploaded ${assets.length} images — first image applied to this placeholder`);
        }
        return { id: first.id, url: first.url };
      },
      uploading: uploadReplacementMutation.isPending,
      getGalleryAsset: (id: string) => galleryMapRef.current.get(id),
      uploadTracker: uploadTrackerRef.current ?? undefined,
    }),
    [uploadReplacementMutation],
  );

  const docWidth = sourceDoc?.width ?? 0;
  const autoScale = sourceDoc ? ExportService.autoScaleFor(sourceDoc) : 1;
  const baseWidth = Math.round(docWidth * autoScale);

  /* ------------------------------------------------ render */

  if (!ready) {
    if (!projectLoading && !templateLoading && !sourceDoc) {
      return (
        <div className="flex h-screen flex-col items-center justify-center gap-3 bg-slate-100 dark:bg-slate-950">
          <p className="text-sm text-slate-500">This design is no longer available.</p>
          <Button onClick={() => router.push('/dashboard')}>Browse templates</Button>
        </div>
      );
    }
    return <EditorSkeleton />;
  }

  return (
    <>
      <RoohaeErrorBoundary
        scope="Design Editor"
        preserveWorkMessage="Your design and local recovery draft are preserved. Retry rendering the workspace without losing your edits."
      >
      <EditorWorkspace
        mode="user"
        document={sourceDoc}
        title={title}
        onTitleChange={handleTitleChange}
        onRenameTitle={handleRenameTitle}
        onBack={() => void handleBack()}
        resolveAsset={resolveAsset}
        fetchImageBlob={fetchImageBlob}
        uploadGeneratedAsset={handleUploadGeneratedAsset}
        onDocumentChange={handleDocumentChange}
        onReady={handleEditorReady}
        saveStatus={saveStatus}
        lastSavedAt={lastSavedAt}
        saveError={lastError}
        onRetrySave={handleRetrySave}
        // Customization editor, not a design editor.
        sidebarSections={SIDEBAR_SECTIONS}
        placeholderBrowser={placeholderBrowser}
        fonts={fonts ?? []}
        onPreview={() => void openPreview()}
        topBarActions={
          <>
            {/**
             * BUTTON: Save
             *
             * LOCATION:
             * User Editor TopBar Actions
             *
             * COMPONENT:
             * ProjectEditor (Button)
             *
             * CLICK HANDLER:
             * persist({ manual: true, withThumbnail: true })
             *
             * FLOW:
             * Button
             * → persist({ manual: true })
             * → IF Draft mode (no projectId):
             *     → POST /projects { templateId, title, document, thumbnail }
             *     → projectsService.createFromTemplate()
             *     → Clones template, verifies locked objects & creates Project record
             *     → router.replace(`/editor/${newProject.id}`)
             * → IF Saved mode (has projectId):
             *     → PATCH /projects/:id { title, document, thumbnail }
             *     → projectsService.update()
             *     → Verifies locked elements remain byte-identical
             *     → ProjectModel.updateOne()
             *
             * PURPOSE:
             * Converts draft session into a saved project or triggers immediate manual save.
             */ }
            <Button
              size="sm"
              variant={!projectId || hasUnsavedChanges || saveStatus === 'error' ? 'primary' : 'outline'}
              loading={createMutation.isPending || (saveStatus === 'saving' && !exporting)}
              className="shrink-0"
              onClick={() => void saveNow({ manual: true, withThumbnail: true })}
            >
              <Save className="h-4 w-4" /> Save
            </Button>

            {/**
             * BUTTON: Download (Dropdown)
             *
             * LOCATION:
             * User Editor TopBar Actions
             *
             * COMPONENT:
             * ProjectEditor (DropdownMenuTrigger + DropdownMenuItems)
             *
             * CLICK HANDLER:
             * download(format, scale)
             *
             * FLOW:
             * Button
             * → download(format)
             * → persist({ manual: true }) [Ensures current canvas state is saved]
             * → ExportService.export(document, { format, scale })
             * → Offscreen canvas renders at native resolution or 300 DPI PDF
             * → downloadBlob() / downloadDataUrl()
             *
             * PURPOSE:
             * Generates full-resolution PNG, JPG, or print-ready PDF export for customer.
             */ }
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant={projectId ? 'primary' : 'outline'} loading={exporting} className="shrink-0">
                  <Download className="h-4 w-4" /> Download
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {EXPORT_FORMATS.map((format) => (
                  <DropdownMenuItem key={format} onSelect={() => void download(format)}>
                    {format.toUpperCase()}
                    <span className="ml-auto text-xs text-slate-400">
                      {format === 'pdf' ? 'Print-ready' : `${baseWidth}px wide`}
                    </span>
                  </DropdownMenuItem>
                ))}
                {[2, 4].map((mult) => (
                  <DropdownMenuItem
                    key={mult}
                    onSelect={() => void download('png', autoScale * mult)}
                  >
                    PNG {mult}×
                    <span className="ml-auto text-xs text-slate-400">
                      {baseWidth * mult}px wide
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      </RoohaeErrorBoundary>

      <PreviewCardDialog
        open={previewOpen}
        onOpenChange={handlePreviewOpenChange}
        pair={previewPair}
        initialImageUrl={previewInitialUrl}
        pairedImageUrl={previewPairedUrl}
        loading={previewLoading}
        onFlip={() => setPreviewPair((prev) => (prev ? togglePreviewFlip(prev) : prev))}
      />

      <SessionRecoveryDialog
        open={sessionExpired && Boolean(user?.email)}
        email={user?.email ?? ''}
        apiClient={api}
        onRestored={(restoredUser, tokens) => {
          setSession(restoredUser as any, tokens);
          void retrySave();
        }}
        onDiscardAndLogin={() => {
          clear();
          router.replace('/login');
        }}
      />

      <SaveConflictDialog
        conflict={conflict}
        busy={resolvingConflict}
        onReloadLatest={() => void handleReloadLatest()}
        onOverwriteMine={() => void handleOverwriteMine()}
      />

      <RoohaeConfirmDialog
        open={Boolean(templateUpdatePrompt) && !reviewUpdateOpen}
        onOpenChange={(next) => {
          if (!next && templateUpdatePrompt) {
            dismissedTemplateVersionRef.current = templateUpdatePrompt.versionNumber;
            setTemplateUpdatePrompt(null);
          }
        }}
        title="New template version available"
        description="The design team has published an updated version. Your current work has been protected and will not be replaced automatically."
        confirmLabel="Review New Version"
        cancelLabel="Continue Editing"
        tone="default"
        loading={applyingTemplateUpdate}
        onConfirm={() => {
          setReviewUpdateOpen(true);
        }}
      />

      <Dialog
        open={reviewUpdateOpen && Boolean(templateUpdatePrompt)}
        onOpenChange={(next) => {
          if (!next) setReviewUpdateOpen(false);
        }}
      >
        <DialogContent
          title={
            templateUpdatePrompt
              ? `Review Template Version ${templateUpdatePrompt.versionNumber}`
              : 'Review New Version'
          }
          description={
            templateUpdatePrompt?.mode === 'merge'
              ? 'Safe merge applies non-conflicting template updates while preserving your personal customizations.'
              : templateUpdatePrompt?.publishedAt
                ? `Published ${new Date(templateUpdatePrompt.publishedAt).toLocaleString()}. Switching replaces your unsaved local draft.`
                : 'Switching replaces your unsaved local draft with the latest published template.'
          }
          className="max-w-lg"
        >
          <div className="space-y-4">
            {templateUpdatePrompt?.mode === 'merge' && templateUpdatePrompt.mergeSummary ? (
              <div className="rounded-xl border border-[#E7E0D3] bg-[#F8F6F0] p-3 text-xs text-[#3C352E] space-y-1">
                <p className="font-semibold">Safe Merge Summary</p>
                <p>
                  Added: {templateUpdatePrompt.mergeSummary.addedObjects} · Removed unchanged:{' '}
                  {templateUpdatePrompt.mergeSummary.removedObjects} · Updated:{' '}
                  {templateUpdatePrompt.mergeSummary.updatedObjects}
                </p>
                <p className="text-[#5C5349]">
                  Preserved personal edits: {templateUpdatePrompt.mergeSummary.preservedCustomizations}
                </p>
              </div>
            ) : null}
            {templateUpdatePrompt?.thumbnailUrl ? (
              <div className="flex items-center justify-center rounded-2xl border border-[#E7E0D3] bg-[#F8F6F0] p-4">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={templateUpdatePrompt.thumbnailUrl}
                  alt={`Template Version ${templateUpdatePrompt.versionNumber}`}
                  className="max-h-64 max-w-full rounded-lg object-contain shadow-sm bg-white"
                />
              </div>
            ) : null}

            <div className="flex flex-col-reverse gap-2 border-t border-[#E7E0D3]/70 pt-4 sm:flex-row sm:items-center sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  if (templateUpdatePrompt) {
                    dismissedTemplateVersionRef.current = templateUpdatePrompt.versionNumber;
                  }
                  setReviewUpdateOpen(false);
                  setTemplateUpdatePrompt(null);
                }}
              >
                Continue Editing
              </Button>
              <Button
                type="button"
                loading={applyingTemplateUpdate}
                onClick={() => void applyLatestTemplateVersion()}
              >
                {templateUpdatePrompt?.mode === 'merge'
                  ? `Apply Safe Updates (v${templateUpdatePrompt.versionNumber})`
                  : templateUpdatePrompt
                    ? `Switch to Version ${templateUpdatePrompt.versionNumber}`
                    : 'Switch to Latest'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
