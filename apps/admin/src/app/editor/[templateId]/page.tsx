/**
 * FILE PURPOSE:
 * Full-screen template authoring studio for administrators.
 *
 * MAIN RESPONSIBILITY:
 * Loads the master template document JSON, resolves referenced assets,
 * pre-loads fonts, provides real-time 4-second debounced autosave,
 * supports high-resolution exports (PNG, JPG, PDF), and handles publishing status.
 *
 * CONNECTED SYSTEMS:
 * - Admin Console route: /editor/[templateId]
 * - packages/ui (EditorWorkspace)
 * - packages/editor-sdk (RoohaeEditor, ExportService, loadFonts)
 * - packages/shared (schemas, constants)
 */

'use client';

import { use, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Download, Globe2, History, Save } from 'lucide-react';
import { toast } from 'sonner';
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
  Badge,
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
  PreviewCardDialog,
  resolveGridFsAssetUrl,
  RoohaeConfirmDialog,
  SaveConflictDialog,
  saveEditorRecoveryDraft,
  SessionRecoveryDialog,
  TemplateVersionHistoryDialog,
  type EditorRecoveryDraft,
  useEditorSaveManager,
  useSessionKeepAlive,
} from '@roohae/ui';
import { api, API_BASE_URL, useAuthStore } from '@/lib/api';
import {
  collectAssetIds,
  EXPORT_FORMATS,
  type ExportFormat,
  isIconAsset,
  isImageAsset,
  type Template,
} from '@roohae/shared';
import {
  useFonts,
  useInfiniteAssets,
  usePublishTemplateVersion,
  useResolveAssets,
  useRollbackTemplateVersion,
  useSaveTemplate,
  useSetTemplateStatus,
  useSyncTemplateThumbnail,
  useTemplate,
  useTemplateVersions,
  useUploadAssets,
  useUploadGeneratedAsset,
} from '@/lib/queries';

const TEMPLATE_SIDEBAR_SECTIONS = ['text', 'shapes', 'images', 'tools', 'background', 'layers'] as const;
const SIDEBAR_SECTIONS = [...TEMPLATE_SIDEBAR_SECTIONS];

export default function TemplateEditorPage({
  params,
}: {
  params: Promise<{ templateId: string }>;
}) {
  const { templateId } = use(params);
  const router = useRouter();
  const { user, sessionExpired, setSession, clear } = useAuthStore();
  useSessionKeepAlive(api, !sessionExpired);

  const { data: template, isLoading, isFetchedAfterMount, refetch } = useTemplate(templateId);
  const { data: fonts } = useFonts();
  const [assetSearch, setAssetSearch] = useState('');
  const [assetKind, setAssetKind] = useState('');
  const [assetSort, setAssetSort] = useState<'newest' | 'oldest'>('newest');
  const {
    data: assetPages,
    isLoading: assetsLoading,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  } = useInfiniteAssets({ search: assetSearch, kind: assetKind, sort: assetSort });
  const uploadMutation = useUploadAssets();
  const uploadGeneratedMutation = useUploadGeneratedAsset();
  const saveMutation = useSaveTemplate(templateId);
  const syncThumbnailMutation = useSyncTemplateThumbnail(templateId);
  const statusMutation = useSetTemplateStatus();
  const publishVersionMutation = usePublishTemplateVersion(templateId);
  const rollbackMutation = useRollbackTemplateVersion(templateId);
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const { data: versions = [], isLoading: versionsLoading, refetch: refetchVersions } = useTemplateVersions(templateId, historyOpen);

  // Assets referenced by the document may be outside the browsed pages —
  // resolve them explicitly so every image always loads.
  const docAssetIds = useMemo(
    () => (template ? collectAssetIds(template.document) : []),
    [template],
  );
  const { data: resolvedDocAssets } = useResolveAssets(docAssetIds);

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

  const editorRef = useRef<RoohaeEditor | null>(null);
  const recoveryKey = `tpl:${templateId}`;
  const [recoveredDraft, setRecoveredDraft] = useState<EditorRecoveryDraft | null>(null);
  const [draftChecked, setDraftChecked] = useState(false);

  useEffect(() => {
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

  // Fabric initializes once fresh server data + fonts + IndexedDB draft check are ready — and NEVER tears down on saves.
  const assetsReadyNow = !template || docAssetIds.length === 0 || Boolean(resolvedDocAssets);
  const assetsReadyOnceRef = useRef(false);
  if (assetsReadyNow) assetsReadyOnceRef.current = true;
  const editorReady =
    Boolean(template) &&
    isFetchedAfterMount &&
    fontsReady &&
    draftChecked &&
    assetsReadyOnceRef.current;

  const recoveryDecision = useMemo(
    () =>
      template && isFetchedAfterMount && draftChecked
        ? evaluateRecoveryDraft(recoveredDraft, template.updatedAt, template.revision)
        : 'none',
    [recoveredDraft, template, isFetchedAfterMount, draftChecked],
  );
  const useRecovered = recoveryDecision === 'restore';
  const resolvedInitialDoc = useRecovered ? recoveredDraft!.document : template?.document;
  const initialDocumentRef = useRef(resolvedInitialDoc);
  if (isFetchedAfterMount && draftChecked && resolvedInitialDoc && !initialDocumentRef.current) {
    initialDocumentRef.current = resolvedInitialDoc;
  }
  const activeDocument = initialDocumentRef.current;
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewPair, setPreviewPair] = useState<PreviewPairState | null>(null);
  const [previewInitialUrl, setPreviewInitialUrl] = useState<string | null>(null);
  const [previewPairedUrl, setPreviewPairedUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewSessionRef = useRef(0);
  const [exporting, setExporting] = useState(false);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [title, setTitle] = useState('');
  const titleRef = useRef(title);
  titleRef.current = title;
  const initializedRef = useRef(false);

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
    documentId: templateId,
    documentType: 'template',
    authExpired: sessionExpired,
    performSave: async ({ expectedRevision }) => {
      const editor = editorRef.current;
      if (!editor) throw new Error('Editor is not ready');
      editor.flushPendingCommit();
      const docSnapshot = editor.getDocument();
      const saved = await saveMutation.mutateAsync({
        title: titleRef.current || undefined,
        document: docSnapshot,
        ...(expectedRevision !== null ? { expectedRevision } : {}),
      });
      return { revision: saved.revision ?? 0, updatedAt: saved.updatedAt };
    },
    syncThumbnail: async ({ revision }) => {
      const editor = editorRef.current;
      if (!editor) return;
      await syncThumbnailMutation.mutateAsync({
        revision,
        thumbnail: editor.getThumbnail(),
      });
    },
    onDraftBackup: (seq, rev) => {
      const editor = editorRef.current;
      if (!editor) return;
      const doc = editor.getDocument();
      saveEditorRecoveryDraft(recoveryKey, {
        documentId: templateId,
        documentType: 'template',
        localRevision: seq,
        assetIds: collectAssetIds(doc),
        title: titleRef.current,
        document: doc,
        savedAt: Date.now(),
        baseRevision: rev ?? template?.revision,
      });
    },
    onDraftClear: () => clearEditorRecoveryDraft(recoveryKey),
    onSuccessMessage: () => toast.success('Template saved'),
    onErrorMessage: (msg) => toast.error(msg),
    shouldSkipRetry: () => useAuthStore.getState().sessionExpired,
    shouldDeferAutosave: () => Boolean(editorRef.current?.isActivelyTransforming()),
    hasPendingUploads: () => Boolean(editorRef.current?.hasPendingMediaUploads()),
    waitForPendingUploads: () => editorRef.current?.waitForPendingMediaUploads() ?? Promise.resolve(),
    onVisibilityResume: async () => {
      await api.ensureFreshAccessToken().catch(() => undefined);
      const res = await refetch();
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
    if (!template || !isFetchedAfterMount || !draftChecked || initializedRef.current) return;
    initializedRef.current = true;
    syncServerRevision(template.revision ?? 0, { updatedAt: template.updatedAt });
    if (recoveryDecision === 'restore' && recoveredDraft) {
      setTitle(recoveredDraft.title);
      markDirty();
      toast.info('Restored unsaved template changes from local recovery');
    } else {
      setTitle(template.title);
      if (recoveryDecision === 'conflict') {
        clearEditorRecoveryDraft(recoveryKey);
        toast.warning('Newer server version detected; kept latest saved template.');
      }
    }
  }, [template, draftChecked, recoveryDecision, recoveredDraft, recoveryKey, syncServerRevision, markDirty]);

  const browsedAssets = useMemo(
    () => assetPages?.pages.flatMap((p) => p.items) ?? [],
    [assetPages],
  );

  // Resolve assetId → original URL: explicitly-resolved document assets
  // plus everything browsed in the library panel.
  const localAssetUrlsRef = useRef(new Map<string, string>());
  const assetMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const asset of resolvedDocAssets ?? []) map.set(asset.id, asset.url);
    for (const asset of browsedAssets) map.set(asset.id, asset.url);
    return map;
  }, [resolvedDocAssets, browsedAssets]);
  const assetMapRef = useRef(assetMap);
  assetMapRef.current = assetMap;

  const fetchImageBlob = useMemo(
    () => createAuthenticatedImageFetcher(api, API_BASE_URL),
    [],
  );

  const resolveAsset = useCallback((id: string) => {
    const raw = assetMapRef.current.get(id) ?? localAssetUrlsRef.current.get(id) ?? id;
    return raw ? resolveGridFsAssetUrl(API_BASE_URL, raw) : undefined;
  }, []);

  const filteredLibraryAssets = useMemo(
    () => browsedAssets.filter((a) => isImageAsset(a) || isIconAsset(a)),
    [browsedAssets],
  );

  const assetBrowser = useMemo(
    () => ({
      assets: filteredLibraryAssets,
      loading: assetsLoading,
      onSearch: setAssetSearch,
      onUpload: (files: File[]) => uploadMutation.mutate({ files }),
      onUploadBackground: async (file: File) => {
        const assets = await uploadMutation.mutateAsync({ files: [file] });
        const first = assets[0]!;
        localAssetUrlsRef.current.set(first.id, first.url);
        return { id: first.id, url: first.url };
      },
      uploading: uploadMutation.isPending,
      kind: assetKind,
      onKindChange: setAssetKind,
      sort: assetSort,
      onSortChange: setAssetSort,
      hasMore: hasNextPage,
      loadingMore: isFetchingNextPage,
      onLoadMore: () => void fetchNextPage(),
    }),
    [
      filteredLibraryAssets,
      assetsLoading,
      uploadMutation,
      assetKind,
      assetSort,
      hasNextPage,
      isFetchingNextPage,
      fetchNextPage,
    ],
  );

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

  const handleUploadGeneratedAsset = useCallback(
    async (blob: Blob, fileName: string, purpose?: 'background-removal' | 'signature' | 'generated') => {
      const asset = await uploadGeneratedMutation.mutateAsync({
        blob,
        fileName,
        purpose,
        templateId,
      });
      localAssetUrlsRef.current.set(asset.id, asset.url);
      return { id: asset.id, url: asset.url };
    },
    [uploadGeneratedMutation, templateId],
  );

  const handleRetrySave = useCallback(() => {
    void retrySave();
  }, [retrySave]);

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

  async function publishNewChanges() {
    const ok = await saveNow({ manual: true, withThumbnail: true });
    if (!ok) return;
    const result = await publishVersionMutation.mutateAsync({
      thumbnail: editorRef.current?.getThumbnail(),
    });
    setPublishConfirmOpen(false);
    await refetch();
    toast.success(`Published Version ${result.version.versionNumber} · All changes published`);
  }

  async function publish() {
    if (template?.status === 'published') {
      const ok = await saveNow({ manual: true, withThumbnail: true });
      if (!ok) return;
      statusMutation.mutate({
        id: templateId,
        status: 'draft',
      });
      return;
    }
    await publishNewChanges();
  }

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
    router.push('/templates');
  }

  async function handleReloadLatest() {
    setResolvingConflict(true);
    try {
      const res = await refetch();
      const latest: Template | undefined = res.data;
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
      const res = await refetch();
      const latestRev = res.data?.revision ?? conflict?.serverRevision ?? 0;
      await resolveConflictOverwrite(latestRev);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setResolvingConflict(false);
    }
  }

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
      const ok = await saveNow({ manual: true, withThumbnail: true });
      if (!ok) return;
      const exporter = new ExportService(resolveAsset, fetchImageBlob);
      await exporter.export(editor.getDocument(), {
        format,
        scale,
        fileName: (title || 'design').replace(/[^\w-]+/g, '-').toLowerCase(),
      });
      toast.success(`Exported as ${format.toUpperCase()}`);
    } catch (err) {
      toast.error(apiErrorMessage(err));
    } finally {
      setExporting(false);
    }
  }

  const docWidth = template?.document?.width ?? 0;
  const autoScale = template?.document ? ExportService.autoScaleFor(template.document) : 1;
  const baseWidth = Math.round(docWidth * autoScale);

  if (!editorReady || !template) {
    if (!isLoading && !template) {
      return (
        <div className="flex h-screen items-center justify-center bg-slate-100 text-sm text-slate-400 dark:bg-slate-950">
          Template not found.
        </div>
      );
    }
    return <EditorSkeleton label="Preparing the template editor…" />;
  }

  return (
    <>
      <EditorWorkspace
      mode="admin"
      document={activeDocument}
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
      sidebarSections={SIDEBAR_SECTIONS}
      assetBrowser={assetBrowser}
      fonts={fonts ?? []}
      onPreview={() => void openPreview()}
      topBarActions={
        <>
          {template.status === 'published' && (template.hasUnpublishedChanges || hasUnsavedChanges) ? (
            <Badge variant="warning" className="shrink-0">
              Unpublished changes
            </Badge>
          ) : template.status === 'published' ? (
            <Badge variant="success" className="shrink-0">
              Published · v{template.publishedVersionNumber ?? 1}
            </Badge>
          ) : (
            <Badge variant="warning" className="shrink-0 capitalize">
              {template.status}
            </Badge>
          )}
          <Button
            size="sm"
            variant={hasUnsavedChanges || saveStatus === 'error' ? 'primary' : 'outline'}
            loading={saveStatus === 'saving'}
            className="shrink-0"
            onClick={() => void saveNow({ manual: true, withThumbnail: true })}
          >
            <Save className="h-4 w-4" />
            Save
          </Button>
          {/**
           * BUTTON: Download (Dropdown)
           *
           * LOCATION:
           * Admin Editor TopBar Actions
           *
           * COMPONENT:
           * TemplateEditorPage (DropdownMenuTrigger + DropdownMenuItems)
           *
           * CLICK HANDLER:
           * download(format, scale)
           *
           * FLOW:
           * Button
           * → download(format)
           * → persist(true) [Saves document + thumbnail to API]
           * → new ExportService(resolveAsset)
           * → exporter.export(doc, { format, scale })
           * → StaticCanvas renders offscreen (or pdf-lib creates 300 DPI PDF)
           * → downloadDataUrl() / downloadBlob() triggers browser download
           *
           * PURPOSE:
           * Exports current template design to PNG, JPG, or 300 DPI print-ready PDF.
           */ }
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" loading={exporting} className="shrink-0">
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

          {/**
           * BUTTON: Publish / Unpublish
           *
           * LOCATION:
           * Admin Editor TopBar Actions
           *
           * COMPONENT:
           * TemplateEditorPage (Button)
           *
           * CLICK HANDLER:
           * publish()
           *
           * FLOW:
           * Button
           * → publish()
           * → persist(true) [Saves document + thumbnail]
           * → statusMutation.mutate({ id, status: 'published' | 'draft' })
           * → PATCH /templates/:id/status
           * → templatesService.setStatus()
           * → MongoDB TemplateModel.updateOne()
           * → Query invalidation updates UI status badge
           *
           * PURPOSE:
           * Toggles template between draft (admin only) and published (discoverable by users).
           */ }
          <Button
            size="sm"
            variant="outline"
            className="shrink-0"
            onClick={() => {
              setHistoryOpen(true);
              void refetchVersions();
            }}
          >
            <History className="h-4 w-4" /> History
          </Button>
          {template.status === 'published' && (template.hasUnpublishedChanges || hasUnsavedChanges) && (
            <Button
              size="sm"
              loading={publishVersionMutation.isPending}
              className="shrink-0"
              onClick={() => setPublishConfirmOpen(true)}
            >
              <Globe2 className="h-4 w-4" />
              Publish New Changes
            </Button>
          )}
          <Button
            size="sm"
            variant={template.status === 'published' ? 'outline' : 'primary'}
            loading={statusMutation.isPending || publishVersionMutation.isPending}
            className="shrink-0"
            onClick={() => void publish()}
          >
            <Globe2 className="h-4 w-4" />
            {template.status === 'published' ? 'Unpublish' : 'Publish'}
          </Button>
        </>
      }
    />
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
      open={publishConfirmOpen}
      onOpenChange={setPublishConfirmOpen}
      title="Publish new template changes?"
      description="This will make the latest template version available to users who are still using the unmodified original. Saved personal designs will remain unchanged."
      confirmLabel="Publish New Changes"
      tone="default"
      loading={publishVersionMutation.isPending || saveStatus === 'saving'}
      onConfirm={() => void publishNewChanges()}
    />
    <TemplateVersionHistoryDialog
      open={historyOpen}
      onOpenChange={setHistoryOpen}
      templateTitle={title}
      versions={versions}
      loading={versionsLoading}
      restoring={rollbackMutation.isPending}
      onRestoreVersion={async (versionId) => {
        const result = await rollbackMutation.mutateAsync(versionId);
        if (editorRef.current && result.template.document) {
          await editorRef.current.replaceDocument(result.template.document, { markDirty: false });
          syncServerRevision(result.template.revision ?? 0, {
            forceReset: true,
            updatedAt: result.template.updatedAt,
          });
        }
        await refetchVersions();
        toast.success(`Restored as Version ${result.version.versionNumber}`);
      }}
    />
    </>
  );
}
