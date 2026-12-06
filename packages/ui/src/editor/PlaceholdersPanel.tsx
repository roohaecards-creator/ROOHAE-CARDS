'use client';

/**
 * FILE PURPOSE:
 * Customer image placeholder replacement and gallery browser panel.
 *
 * MAIN RESPONSIBILITY:
 * Lists admin-curated image placeholders marked as editable, allowing end users to swap images
 * via pre-approved gallery collections or bounded custom uploads, replacing project copies safely.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/editor/LeftSidebar.tsx (renders PlaceholdersPanel in user mode)
 * - packages/editor-sdk/src/RoohaeEditor.ts (calls editor.replaceImage)
 * - apps/user/src/components/ProjectEditor.tsx (supplies uploadReplacement handler)
 */

import { AlertCircle, CheckCircle2, Images, ImageIcon, Loader2, RotateCcw, Upload } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { REPLACEMENT_ACCEPT, REPLACEMENT_MAX_MB } from '@roohae/shared';
import type { ImagePlaceholder, RoohaeEditor } from '@roohae/editor-sdk';
import { cn } from '../lib/cn';
import { classifyUploadError } from '../lib/api';
import { ImageUploadTracker, type ImageUploadEntry } from '../lib/image-upload-state';
import { Button, EmptyState, Input } from '../components/basics';
import { Dialog, DialogContent } from '../components/overlays';

export interface GalleryAssetInfo {
  id: string;
  url: string;
  thumbUrl?: string;
  name?: string;
}

export interface PlaceholderBrowserProps {
  /** Upload the file and return the stored asset. Never compresses the original. */
  uploadReplacement: (
    file: File,
    options?: {
      operationId?: string;
      onProgress?: (loadedBytes: number, totalBytes?: number) => void;
    },
  ) => Promise<{ id: string; url: string; fit?: 'stretch' | 'contain' }>;
  uploading?: boolean;
  /** Resolve an allowed gallery asset id to its display info. */
  getGalleryAsset?: (assetId: string) => GalleryAssetInfo | undefined;
  /** Optional shared upload state machine synchronized with SaveController. */
  uploadTracker?: ImageUploadTracker;
}

/**
 * The "Editable Images" panel (user editor only). Lists ONLY the image
 * placeholders the administrator marked editable — locked images never
 * appear here. Two replacement paths per placeholder, both admin-controlled:
 *   - Choose From Gallery: the admin-curated allowedAssetIds (never the
 *     full library)
 *   - Upload Custom Image: only when allowCustomUpload is enabled
 * Replacements touch ONLY the user's project copy; templates are immutable.
 */
export function PlaceholdersPanel({
  editor,
  placeholders,
  browser,
}: {
  editor: RoohaeEditor | null;
  placeholders: ImagePlaceholder[];
  browser: PlaceholderBrowserProps;
}) {
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [galleryFor, setGalleryFor] = useState<ImagePlaceholder | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pendingRef = useRef<ImagePlaceholder | null>(null);
  const fallbackTrackerRef = useRef<ImageUploadTracker | null>(null);
  if (!browser.uploadTracker && !fallbackTrackerRef.current) {
    fallbackTrackerRef.current = new ImageUploadTracker();
  }
  const tracker = browser.uploadTracker ?? fallbackTrackerRef.current!;
  const [uploadEntries, setUploadEntries] = useState<ReadonlyMap<string, ImageUploadEntry>>(() =>
    tracker.getAll(),
  );

  useEffect(() => {
    return tracker.subscribe(setUploadEntries);
  }, [tracker]);

  const filtered = useMemo(
    () =>
      placeholders.filter((p) => p.label.toLowerCase().includes(search.trim().toLowerCase())),
    [placeholders, search],
  );

  function requestUpload(placeholder: ImagePlaceholder) {
    if (!placeholder.allowCustomUpload) return;
    pendingRef.current = placeholder;
    fileInputRef.current?.click();
  }

  async function executeFileUpload(
    placeholder: ImagePlaceholder,
    file: File,
    reuseOperationId?: string,
  ) {
    if (!editor) return;
    const previewUrl =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : undefined;
    const opId = tracker.startSelection(placeholder.id, file, previewUrl, reuseOperationId);
    tracker.markValidating(placeholder.id, opId);
    setBusyId(placeholder.id);

    const uploadPromise = (async () => {
      const asset = await browser.uploadReplacement(file, {
        operationId: opId,
        onProgress: (loadedBytes, totalBytes) => {
          tracker.updateProgress(placeholder.id, opId, loadedBytes, totalBytes);
          if (totalBytes && loadedBytes >= totalBytes) {
            tracker.markProcessing(placeholder.id, opId);
          }
        },
      });
      tracker.markAssetCreated(placeholder.id, opId, asset.id);
      await editor.replaceImage(placeholder.id, asset.id, asset.url, { fit: asset.fit });
      tracker.markAttached(placeholder.id, asset.id);
      return asset;
    })();

    tracker.markUploading(placeholder.id, opId, uploadPromise);
    try {
      await uploadPromise;
      toast.success(`Uploaded "${placeholder.label}"`);
    } catch (err) {
      const { category, message } = classifyUploadError(err);
      tracker.markFailed(placeholder.id, opId, message, category);
      toast.error(message);
    } finally {
      setBusyId(null);
    }
  }

  async function onFilePicked(files: FileList | null) {
    const file = files?.[0];
    const placeholder = pendingRef.current;
    pendingRef.current = null;
    if (!file || !placeholder || !editor) return;

    const accept = placeholder.accept?.length ? placeholder.accept : [...REPLACEMENT_ACCEPT];
    const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
    if (!accept.includes(ext === 'jpeg' ? 'jpg' : ext) && !accept.includes(ext)) {
      toast.error(`"${placeholder.label}" accepts: ${accept.join(', ').toUpperCase()}`);
      return;
    }
    const maxMB = placeholder.maxSizeMB ?? REPLACEMENT_MAX_MB;
    if (file.size > maxMB * 1024 * 1024) {
      toast.error(`Image must be smaller than ${maxMB} MB`);
      return;
    }

    await executeFileUpload(placeholder, file);
  }

  async function pickFromGallery(placeholder: ImagePlaceholder, asset: GalleryAssetInfo) {
    if (!editor) return;
    setGalleryFor(null);
    setBusyId(placeholder.id);
    try {
      await editor.replaceImage(placeholder.id, asset.id, asset.url);
      tracker.markAttached(placeholder.id, asset.id);
      toast.success(`Replaced "${placeholder.label}"`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Replacement failed');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-3">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={(e) => {
          void onFilePicked(e.target.files);
          e.target.value = '';
        }}
      />

      <Input placeholder="Search images…" value={search} onChange={(e) => setSearch(e.target.value)} />

      {filtered.length === 0 ? (
        <EmptyState
          icon={<ImageIcon className="h-7 w-7" />}
          title="No editable images"
          description="This design has no image placeholders you can replace."
          className="p-6"
        />
      ) : (
        <ul className="space-y-2.5">
          {filtered.map((placeholder) => {
            const hasGallery = placeholder.allowedAssetIds.length > 0;
            const entry = uploadEntries.get(placeholder.id);
            const state = entry?.state;
            const isUploading =
              busyId === placeholder.id ||
              state === 'SELECTED' ||
              state === 'VALIDATING' ||
              state === 'UPLOADING' ||
              state === 'RETRYING' ||
              state === 'PROCESSING' ||
              state === 'GRIDFS_STORED';
            const isProcessing = state === 'PROCESSING' || state === 'GRIDFS_STORED';
            const isSavingDesign = state === 'SAVING_DESIGN';
            const isFailed = state === 'FAILED';
            const isPersisted = state === 'COMPLETED';
            const isUploaded =
              isPersisted ||
              state === 'ASSET_CREATED' ||
              state === 'ATTACHED_TO_DOCUMENT' ||
              placeholder.replaced;
            const progressPct =
              entry?.totalBytes && entry.loadedBytes !== undefined && entry.totalBytes > 0
                ? Math.min(99, Math.round((entry.loadedBytes / entry.totalBytes) * 100))
                : null;
            const thumbSrc = entry?.previewUrl ?? placeholder.src;
            return (
              <li
                key={placeholder.id}
                className={cn(
                  'rounded-xl border p-2.5 transition-colors',
                  placeholder.selected
                    ? 'border-brand-400 bg-brand-50/70 ring-1 ring-brand-300 dark:border-brand-600 dark:bg-brand-950/40'
                    : 'border-slate-200 dark:border-slate-700',
                )}
              >
                <button
                  className="flex w-full items-center gap-3 text-left"
                  onClick={() => editor?.selectObject(placeholder.id)}
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-slate-100 text-slate-400 dark:bg-slate-800">
                    {thumbSrc ? (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        src={thumbSrc}
                        alt={placeholder.label}
                        className="h-full w-full object-cover"
                        loading="lazy"
                      />
                    ) : (
                      <ImageIcon className="h-5 w-5" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-slate-800 dark:text-slate-100">
                      {placeholder.label}
                    </span>
                    <span
                      className={cn(
                        'flex items-center gap-1 text-xs',
                        isFailed
                          ? 'text-[#A94442]'
                          : isUploading || isSavingDesign
                            ? 'text-[#9A7B47]'
                            : isUploaded
                              ? 'text-[#3D6B4B]'
                              : 'text-slate-500',
                      )}
                    >
                      {isProcessing ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                          <span className="truncate">Processing in GridFS…</span>
                        </>
                      ) : isUploading ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                          <span className="truncate">
                            {progressPct !== null ? `Uploading… ${progressPct}%` : 'Uploading…'}
                          </span>
                        </>
                      ) : isSavingDesign ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                          <span className="truncate">Saving design…</span>
                        </>
                      ) : isFailed ? (
                        <>
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate" title={entry?.error ?? 'Upload failed'}>
                            {entry?.error || 'Upload failed'}
                          </span>
                        </>
                      ) : isPersisted ? (
                        <>
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> Saved
                        </>
                      ) : isUploaded ? (
                        <>
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> Uploaded
                        </>
                      ) : placeholder.assetId || placeholder.src ? (
                        <>
                          <ImageIcon className="h-3.5 w-3.5 shrink-0" /> Ready to replace
                        </>
                      ) : (
                        <>
                          <Upload className="h-3.5 w-3.5 shrink-0" /> Waiting for upload
                        </>
                      )}
                    </span>
                    {entry?.fileName && (
                      <span className="mt-0.5 block truncate text-[11px] text-slate-400">
                        {entry.fileName}
                      </span>
                    )}
                  </span>
                </button>

                <div className="mt-2 flex gap-1.5">
                  {isFailed && entry?.pendingFile && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1 text-xs border-[#E6C7C6] text-[#8F3533] hover:bg-[#FBEFEE]"
                      onClick={() =>
                        void executeFileUpload(placeholder, entry.pendingFile!, entry.operationId)
                      }
                    >
                      <RotateCcw className="h-3.5 w-3.5" /> Retry
                    </Button>
                  )}
                  {hasGallery && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1 text-xs"
                      disabled={isUploading}
                      onClick={() => {
                        editor?.selectObject(placeholder.id);
                        setGalleryFor(placeholder);
                      }}
                    >
                      <Images className="h-3.5 w-3.5" /> Gallery
                    </Button>
                  )}
                  {placeholder.allowCustomUpload ? (
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1 text-xs"
                      disabled={isUploading}
                      onClick={() => {
                        editor?.selectObject(placeholder.id);
                        requestUpload(placeholder);
                      }}
                    >
                      <Upload className="h-3.5 w-3.5" /> Upload
                    </Button>
                  ) : (
                    !hasGallery && (
                      <p className="flex-1 py-1.5 text-center text-[11px] text-slate-400">
                        No replacement options
                      </p>
                    )
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="text-[11px] leading-relaxed text-slate-400">
        PNG, JPG or WEBP up to {REPLACEMENT_MAX_MB} MB. Locked images are managed by the design
        team and cannot be changed.
      </p>

      {/* Choose From Gallery — ONLY the admin-curated options, never the library */}
      <Dialog open={Boolean(galleryFor)} onOpenChange={(open) => !open && setGalleryFor(null)}>
        <DialogContent
          title={galleryFor ? `Choose image — ${galleryFor.label}` : 'Choose image'}
          description="Pick one of the approved options for this image."
          className="max-w-xl"
        >
          {galleryFor && (
            <div className="grid max-h-[55vh] grid-cols-3 gap-2.5 overflow-y-auto pr-1 sm:grid-cols-4">
              {galleryFor.allowedAssetIds
                .map((id) => browser.getGalleryAsset?.(id))
                .filter((a): a is GalleryAssetInfo => Boolean(a))
                .map((asset) => (
                  <button
                    key={asset.id}
                    onClick={() => void pickFromGallery(galleryFor, asset)}
                    title={asset.name}
                    className={cn(
                      'relative aspect-square overflow-hidden rounded-xl border-2 transition-all',
                      galleryFor.assetId === asset.id
                        ? 'border-brand-500 ring-2 ring-brand-300'
                        : 'border-slate-200 hover:border-brand-400 dark:border-slate-700',
                    )}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={asset.thumbUrl ?? asset.url}
                      alt={asset.name ?? 'Gallery option'}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                    {galleryFor.assetId === asset.id && (
                      <span className="absolute right-1 top-1 flex h-5 w-5 items-center justify-center rounded-full bg-brand-500 text-[10px] font-bold text-white">
                        ✓
                      </span>
                    )}
                  </button>
                ))}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
