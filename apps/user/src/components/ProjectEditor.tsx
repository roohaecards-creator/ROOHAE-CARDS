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
import { Download, Eye, RefreshCw, Save } from 'lucide-react';
import { toast } from 'sonner';
import {
  AUTOSAVE_INTERVAL_MS,
  collectAssetIds,
  EXPORT_FORMATS,
  type ExportFormat,
} from '@roohae/shared';
import { ExportService, loadFonts, type RoohaeEditor } from '@roohae/editor-sdk';
import {
  apiErrorMessage,
  Button,
  clearEditorRecoveryDraft,
  Dialog,
  DialogContent,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EditorSkeleton,
  EditorWorkspace,
  loadEditorRecoveryDraft,
  saveEditorRecoveryDraft,
  SessionRecoveryDialog,
  useSessionKeepAlive,
  type SaveStatus,
} from '@roohae/ui';
import { api, useAuthStore } from '@/lib/api';
import {
  useCreateProject,
  useFonts,
  useProject,
  useResolveAssets,
  useSaveProject,
  useTemplate,
  useUploadGeneratedAsset,
  useUploadReplacement,
} from '@/lib/queries';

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

  const { data: project, isLoading: projectLoading } = useProject(projectId);
  // Draft sessions load the published template instead.
  const { data: template, isLoading: templateLoading } = useTemplate(
    projectId ? undefined : templateId,
  );
  const { data: fonts } = useFonts();
  const createMutation = useCreateProject();
  const saveMutation = useSaveProject(projectId);
  const uploadReplacementMutation = useUploadReplacement();
  const uploadGeneratedMutation = useUploadGeneratedAsset();

  const rawSourceDoc = project?.document ?? template?.document;
  const recoveryKey = projectId ?? (templateId ? `draft:${templateId}` : '');
  const recoveredDraft = useMemo(
    () => (recoveryKey ? loadEditorRecoveryDraft(recoveryKey) : null),
    [recoveryKey],
  );
  const useRecovered = Boolean(
    recoveredDraft &&
      (!project?.updatedAt || recoveredDraft.savedAt > new Date(project.updatedAt).getTime()),
  );
  const sourceDoc = useRecovered ? recoveredDraft!.document : rawSourceDoc;
  const sourceTitle = (useRecovered ? recoveredDraft!.title : undefined) ?? project?.title ?? template?.title ?? '';
  const recoveryNoticeShown = useRef(false);
  useEffect(() => {
    if (useRecovered && !recoveryNoticeShown.current) {
      recoveryNoticeShown.current = true;
      toast.info('Restored unsaved changes from local recovery');
    }
  }, [useRecovered]);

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

  const assetsReady = assetIds.length === 0 || Boolean(resolvedAssets);
  const ready = Boolean(sourceDoc) && fontsReady && assetsReady;

  /* ------------------------------------------------ asset resolution */

  const uploadedRef = useRef(new Map<string, string>());
  const assetMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const asset of resolvedAssets ?? []) map.set(asset.id, asset.url);
    return map;
  }, [resolvedAssets]);
  const assetMapRef = useRef(assetMap);
  assetMapRef.current = assetMap;
  const resolveAsset = useCallback(
    (id: string) => assetMapRef.current.get(id) ?? uploadedRef.current.get(id),
    [],
  );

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
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistingRef = useRef(false);
  const pendingSaveRef = useRef<{ manual?: boolean; withThumbnail?: boolean } | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>(useRecovered ? 'dirty' : 'saved');
  const [title, setTitle] = useState('');
  const titleInitialized = useRef(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const [previewFlipped, setPreviewFlipped] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (sourceTitle && !titleInitialized.current) {
      titleInitialized.current = true;
      setTitle(sourceTitle);
    }
  }, [sourceTitle]);

  const titleRef = useRef(title);
  titleRef.current = title;
  const templateIdRef = useRef(templateId);
  templateIdRef.current = templateId;
  const recoveryKeyRef = useRef(recoveryKey);
  recoveryKeyRef.current = recoveryKey;

  /** Manual Save (creates the project) or autosave update with concurrency & recovery guards. */
  const persist = useCallback(
    async (opts: { manual?: boolean; withThumbnail?: boolean } = {}) => {
      const editor = editorRef.current;
      if (!editor) return;

      const docSnapshot = editor.getDocument();
      if (recoveryKeyRef.current) {
        saveEditorRecoveryDraft(recoveryKeyRef.current, {
          title: titleRef.current,
          document: docSnapshot,
          savedAt: Date.now(),
        });
      }

      if (persistingRef.current) {
        pendingSaveRef.current = {
          manual: Boolean(pendingSaveRef.current?.manual || opts.manual),
          withThumbnail: Boolean(pendingSaveRef.current?.withThumbnail || opts.withThumbnail),
        };
        return;
      }

      persistingRef.current = true;
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }

      try {
        // Draft session: ONLY a manual Save may create the project.
        if (!projectIdRef.current) {
          if (!opts.manual) return;
          setSaveStatus('saving');
          const created = await createMutation.mutateAsync({
            templateId: templateIdRef.current!,
            title: titleRef.current || undefined,
            clientRequestId: draftClientRequestIdRef.current,
            document: docSnapshot,
            thumbnail: editor.getThumbnail(),
          });
          clearEditorRecoveryDraft(recoveryKeyRef.current);
          setProjectId(created.id);
          // Swap the URL in place — no remount, same editor instance.
          window.history.replaceState(null, '', `/editor/${created.id}`);
          setSaveStatus('saved');
          toast.success('Saved — your design is now in My Designs');
          return;
        }

        setSaveStatus('saving');
        await saveMutation.mutateAsync({
          title: titleRef.current || undefined,
          document: docSnapshot,
          ...(opts.withThumbnail ? { thumbnail: editor.getThumbnail() } : {}),
        });
        clearEditorRecoveryDraft(recoveryKeyRef.current);
        setSaveStatus('saved');
        if (opts.manual) toast.success('Design saved');
      } catch (err) {
        setSaveStatus('error');
        toast.error(apiErrorMessage(err));
        const status = (err as { response?: { status?: number } })?.response?.status;
        // Retry automatically on transient network/5xx errors once back online.
        if (projectIdRef.current && (!status || status >= 500) && !useAuthStore.getState().sessionExpired) {
          retryTimer.current = setTimeout(() => void persist(), 5000);
        }
      } finally {
        persistingRef.current = false;
        const queued = pendingSaveRef.current;
        pendingSaveRef.current = null;
        if (queued) {
          void persist(queued);
        }
      }
    },
    [createMutation, saveMutation],
  );

  const scheduleAutosave = useCallback(() => {
    setSaveStatus('dirty');
    const editor = editorRef.current;
    if (editor && recoveryKeyRef.current) {
      saveEditorRecoveryDraft(recoveryKeyRef.current, {
        title: titleRef.current,
        document: editor.getDocument(),
        savedAt: Date.now(),
      });
    }
    // Autosave activates only AFTER the first manual save.
    if (!projectIdRef.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void persist(), AUTOSAVE_INTERVAL_MS);
  }, [persist]);

  useEffect(() => {
    const onOnline = () => {
      if (projectIdRef.current && saveStatus === 'error') {
        void persist();
      }
    };
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('online', onOnline);
      if (saveTimer.current) clearTimeout(saveTimer.current);
      if (retryTimer.current) clearTimeout(retryTimer.current);
    };
  }, [persist, saveStatus]);

  /* ------------------------------------------------ preview & export */

  async function openPreview() {
    const editor = editorRef.current;
    if (!editor) return;
    const document = editor.getDocument();
    const exporter = new ExportService(resolveAsset);
    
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
      // Update the saved copy first (never creates a project from a draft).
      if (projectIdRef.current) await persist({ withThumbnail: true });
      const exporter = new ExportService(resolveAsset);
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
        onTitleChange={(t) => {
          setTitle(t);
          scheduleAutosave();
        }}
        onBack={() => {
          if (projectIdRef.current) void persist({ withThumbnail: true });
          router.push(projectIdRef.current ? '/projects' : '/dashboard');
        }}
        resolveAsset={resolveAsset}
        uploadGeneratedAsset={async (blob, fileName, purpose) => {
          const asset = await uploadGeneratedMutation.mutateAsync({
            blob,
            fileName,
            purpose,
            projectId: projectIdRef.current,
            templateId: templateIdRef.current,
          });
          uploadedRef.current.set(asset.id, asset.url);
          return { id: asset.id, url: asset.url };
        }}
        onDocumentChange={scheduleAutosave}
        onReady={(editor) => {
          editorRef.current = editor;
        }}
        saveStatus={saveStatus}
        // Customization editor, not a design editor.
        sidebarSections={['placeholders', 'fields']}
        placeholderBrowser={{
          uploadReplacement: async (file) => {
            const assets = await uploadReplacementMutation.mutateAsync(file);
            for (const asset of assets) uploadedRef.current.set(asset.id, asset.url);
            const first = assets[0]!;
            if (assets.length > 1) {
              toast.info(`Uploaded ${assets.length} images — first image applied to this placeholder`);
            }
            return { id: first.id, url: first.url };
          },
          uploading: uploadReplacementMutation.isPending,
          getGalleryAsset: (id) => galleryMapRef.current.get(id),
        }}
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
              variant={projectId ? 'outline' : 'primary'}
              loading={createMutation.isPending || (saveStatus === 'saving' && !exporting)}
              onClick={() => void persist({ manual: true, withThumbnail: true })}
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
                <Button size="sm" variant={projectId ? 'primary' : 'outline'} loading={exporting}>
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
          if (projectIdRef.current) void persist();
        }}
        onDiscardAndLogin={() => {
          clear();
          router.replace('/login');
        }}
      />
    </>
  );
}
