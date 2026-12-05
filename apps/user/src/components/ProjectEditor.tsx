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
  type ExportFormat,
  type Project,
} from '@roohae/shared';
import { ExportService, loadFonts, type RoohaeEditor } from '@roohae/editor-sdk';
import {
  apiErrorMessage,
  Button,
  clearEditorRecoveryDraft,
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
  loadBestRecoveryDraft,
  resolveGridFsAssetUrl,
  SaveConflictDialog,
  saveEditorRecoveryDraft,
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
  useResolveAssets,
  useSaveProject,
  useSyncProjectThumbnail,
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
  const { user, sessionExpired, setSession, clear } = useAuthStore();
  useSessionKeepAlive(api, !sessionExpired);

  const {
    data: project,
    isLoading: projectLoading,
    isFetchedAfterMount: projectFetched,
    refetch: refetchProject,
  } = useProject(projectId);
  // Draft sessions load the published template instead.
  const { data: template, isLoading: templateLoading } = useTemplate(
    projectId ? undefined : templateId,
  );
  const { data: fonts } = useFonts();
  const createMutation = useCreateProject();
  const saveMutation = useSaveProject(projectId);
  const syncThumbnailMutation = useSyncProjectThumbnail(projectId);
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
      }
    });
    return () => {
      cancelled = true;
    };
  }, [recoveryKey]);

  const serverDataReady = !projectId || projectFetched;
  const recoveryDecision = useMemo(() => {
    if (!recoveredDraft || !draftChecked || !serverDataReady) return 'none';
    if (projectId && !project) return 'none';
    return evaluateRecoveryDraft(recoveredDraft, project?.updatedAt, project?.revision);
  }, [recoveredDraft, draftChecked, serverDataReady, projectId, project]);
  const useRecovered = recoveryDecision === 'restore';
  const resolvedInitialDoc = useRecovered ? recoveredDraft!.document : rawSourceDoc;
  const initialDocRef = useRef(resolvedInitialDoc);
  if (serverDataReady && draftChecked && resolvedInitialDoc && !initialDocRef.current) {
    initialDocRef.current = resolvedInitialDoc;
  }
  const sourceDoc = initialDocRef.current;
  const sourceTitle =
    (useRecovered ? recoveredDraft!.title : undefined) ?? project?.title ?? template?.title ?? '';

  /* ------------------------------------------------ readiness gate */

  const assetIds = useMemo(() => (sourceDoc ? collectAssetIds(sourceDoc) : []), [sourceDoc]);
  const { data: resolvedAssets } = useResolveAssets(assetIds, {
    projectId,
    templateId: projectId ? undefined : templateId,
  });

  // Fonts register with the browser BEFORE the canvas mounts — no swap flash.
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => {
    if (!fonts) return;
    let cancelled = false;
    void loadFonts(fonts).finally(() => {
      if (!cancelled) setFontsReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [fonts]);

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
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const [previewFlipped, setPreviewFlipped] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [resolvingConflict, setResolvingConflict] = useState(false);

  const titleRef = useRef(title);
  titleRef.current = title;
  const templateIdRef = useRef(templateId);
  templateIdRef.current = templateId;
  const recoveryKeyRef = useRef(recoveryKey);
  recoveryKeyRef.current = recoveryKey;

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

      if (!projectIdRef.current) {
        const created = await createMutation.mutateAsync({
          templateId: templateIdRef.current!,
          title: titleRef.current || undefined,
          clientRequestId: draftClientRequestIdRef.current,
          document: docSnapshot,
          thumbnail: editor.getThumbnail(),
        });
        projectIdRef.current = created.id;
        setProjectId(created.id);
        window.history.replaceState(null, '', `/editor/${created.id}`);
        if (manual) {
          toast.success('Saved — your design is now in My Designs');
        }
        return { revision: created.revision ?? 0, updatedAt: created.updatedAt };
      }

      const saved = await saveMutation.mutateAsync({
        projectId: projectIdRef.current,
        title: titleRef.current || undefined,
        document: docSnapshot,
        ...(expectedRevision !== null ? { expectedRevision } : {}),
      });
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
    },
    onDraftClear: () => {
      if (recoveryKeyRef.current) clearEditorRecoveryDraft(recoveryKeyRef.current);
    },
    onSuccessMessage: () => {
      if (projectIdRef.current) toast.success('Design saved');
    },
    onErrorMessage: (msg) => toast.error(msg),
    shouldSkipRetry: () => useAuthStore.getState().sessionExpired,
    shouldDeferAutosave: () => Boolean(editorRef.current?.isActivelyTransforming()),
    onVisibilityResume: async () => {
      await api.ensureFreshAccessToken().catch(() => undefined);
      if (!projectIdRef.current) return;
      const res = await refetchProject();
      const latest = res.data;
      if (
        latest &&
        serverRevision !== null &&
        (latest.revision ?? 0) > serverRevision &&
        !hasUnsavedChanges &&
        editorRef.current
      ) {
        await editorRef.current.replaceDocument(latest.document, { markDirty: false });
        setTitle(latest.title);
        syncServerRevision(latest.revision ?? 0, { forceReset: true, updatedAt: latest.updatedAt });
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
      markDirty();
      toast.info('Restored unsaved changes from local recovery');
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
    const document = editor.getDocument();
    const exporter = new ExportService(resolveAsset, fetchImageBlob);
    
    setPreviewUrls([]);
    setPreviewFlipped(false);
    setPreviewOpen(true);
    
    const urls = await Promise.all(
      document.pages.map((_, i) => exporter.preview(document, i))
    );
    setPreviewUrls(urls);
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

  const handleDocumentChange = useCallback(
    (seq?: number) => {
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
      uploadReplacement: async (file: File) => {
        const assets = await uploadReplacementMutation.mutateAsync(file);
        for (const asset of assets) uploadedRef.current.set(asset.id, asset.url);
        const first = assets[0]!;
        if (assets.length > 1) {
          toast.info(`Uploaded ${assets.length} images — first image applied to this placeholder`);
        }
        return { id: first.id, url: first.url };
      },
      uploading: uploadReplacementMutation.isPending,
      getGalleryAsset: (id: string) => galleryMapRef.current.get(id),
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
      <EditorWorkspace
        mode="user"
        document={sourceDoc}
        title={title}
        onTitleChange={handleTitleChange}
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

      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent 
          title="Preview" 
          className="max-w-4xl bg-[#F8F4EF]"
          style={{
            backgroundImage: 'radial-gradient(#D6CFC4 1px, transparent 1px)',
            backgroundSize: '24px 24px'
          }}
        >
          <div className="flex flex-col items-center justify-center min-h-[50vh]">
            {previewUrls.length > 0 && (
              <div 
                className="relative w-full max-w-2xl h-[65vh] [perspective:2000px] group cursor-pointer"
                onClick={() => previewUrls.length > 1 && setPreviewFlipped(f => !f)}
              >
                <div 
                  className={`relative w-full h-full transition-transform duration-700 [transform-style:preserve-3d] ${previewFlipped ? '[transform:rotateY(180deg)]' : ''}`}
                >
                  {/* Front */}
                  <div className="absolute inset-0 [backface-visibility:hidden] flex items-center justify-center">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img 
                      src={previewUrls[0]}
                      alt="Front preview"
                      className="max-w-full max-h-full object-contain shadow-2xl rounded-sm ring-1 ring-slate-900/5 bg-white" 
                    />
                  </div>
                  {/* Back */}
                  {previewUrls.length > 1 && (
                    <div className="absolute inset-0 [backface-visibility:hidden] [transform:rotateY(180deg)] flex items-center justify-center">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img 
                        src={previewUrls[1]}
                        alt="Back preview"
                        className="max-w-full max-h-full object-contain shadow-2xl rounded-sm ring-1 ring-slate-900/5 bg-white" 
                      />
                    </div>
                  )}
                </div>
              </div>
            )}
            
            {previewUrls.length > 1 && (
              <div className="mt-6 flex items-center gap-3">
                <Button 
                  variant="outline" 
                  onClick={() => setPreviewFlipped(f => !f)}
                  className="rounded-full shadow-sm"
                >
                  <RefreshCw className="h-4 w-4" />
                  Flip Card
                </Button>
                <span className="text-sm text-slate-500">
                  {previewFlipped ? 'Back' : 'Front'} Page
                </span>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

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
    </>
  );
}
