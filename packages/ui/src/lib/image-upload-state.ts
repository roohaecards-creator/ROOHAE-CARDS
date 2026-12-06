/**
 * FILE PURPOSE:
 * Explicit state machine tracking editable image selection, validation,
 * idempotent GridFS upload, processing, document attachment, and persistence.
 */

import type { UploadErrorCategory } from './api';

export type ImageUploadState =
  | 'EMPTY'
  | 'SELECTED'
  | 'VALIDATING'
  | 'UPLOADING'
  | 'PROCESSING'
  | 'GRIDFS_STORED'
  | 'ASSET_CREATED'
  | 'ATTACHED_TO_DOCUMENT'
  | 'SAVING_DESIGN'
  | 'COMPLETED'
  | 'FAILED'
  | 'RETRYING';

export interface ImageUploadEntry {
  placeholderId: string;
  state: ImageUploadState;
  fileName?: string;
  fileSize?: number;
  loadedBytes?: number;
  totalBytes?: number;
  previewUrl?: string;
  assetId?: string;
  error?: string;
  errorCategory?: UploadErrorCategory;
  pendingFile?: File;
  operationId: string;
  updatedAt: number;
}

type UploadListener = (entries: ReadonlyMap<string, ImageUploadEntry>) => void;

const PENDING_UPLOAD_STORAGE_KEY = 'roohae_pending_uploads:';

interface BrowserStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getLocalStorage(): BrowserStorageLike | null {
  const ls = (globalThis as { localStorage?: BrowserStorageLike }).localStorage;
  return ls && typeof ls.getItem === 'function' ? ls : null;
}

export function savePendingUploadMeta(
  recoveryKey: string,
  entries: ReadonlyMap<string, ImageUploadEntry>,
): void {
  const storage = getLocalStorage();
  if (!storage || !recoveryKey) return;
  try {
    const pending = Array.from(entries.values())
      .filter(
        (e) =>
          e.state !== 'COMPLETED' &&
          e.state !== 'EMPTY' &&
          e.state !== 'ATTACHED_TO_DOCUMENT',
      )
      .map((e) => ({
        placeholderId: e.placeholderId,
        fileName: e.fileName,
        fileSize: e.fileSize,
        operationId: e.operationId,
        state: e.state,
        updatedAt: e.updatedAt,
      }));
    if (pending.length === 0) {
      storage.removeItem(`${PENDING_UPLOAD_STORAGE_KEY}${recoveryKey}`);
    } else {
      storage.setItem(
        `${PENDING_UPLOAD_STORAGE_KEY}${recoveryKey}`,
        JSON.stringify(pending),
      );
    }
  } catch {
    // ignore quota issues
  }
}

export function loadPendingUploadMeta(
  recoveryKey: string,
): Array<{ placeholderId: string; fileName?: string; operationId: string }> {
  const storage = getLocalStorage();
  if (!storage || !recoveryKey) return [];
  try {
    const raw = storage.getItem(`${PENDING_UPLOAD_STORAGE_KEY}${recoveryKey}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function clearPendingUploadMeta(recoveryKey: string): void {
  const storage = getLocalStorage();
  if (!storage || !recoveryKey) return;
  try {
    storage.removeItem(`${PENDING_UPLOAD_STORAGE_KEY}${recoveryKey}`);
  } catch {
    // ignore
  }
}

export class ImageUploadTracker {
  private entries = new Map<string, ImageUploadEntry>();
  private activePromises = new Map<string, Promise<unknown>>();
  private listeners = new Set<UploadListener>();

  subscribe(listener: UploadListener): () => void {
    this.listeners.add(listener);
    listener(this.entries);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snapshot = new Map(this.entries);
    for (const fn of this.listeners) fn(snapshot);
  }

  get(placeholderId: string): ImageUploadEntry | undefined {
    return this.entries.get(placeholderId);
  }

  getAll(): ReadonlyMap<string, ImageUploadEntry> {
    return this.entries;
  }

  startSelection(
    placeholderId: string,
    file: File,
    previewUrl?: string,
    reuseOperationId?: string,
  ): string {
    const operationId =
      reuseOperationId ??
      (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${placeholderId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const prev = this.entries.get(placeholderId);
    if (prev?.previewUrl && prev.previewUrl !== previewUrl && prev.previewUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(prev.previewUrl);
      } catch {
        // ignore
      }
    }
    this.activePromises.delete(placeholderId);
    this.entries.set(placeholderId, {
      placeholderId,
      state: reuseOperationId ? 'RETRYING' : 'SELECTED',
      fileName: file.name,
      fileSize: file.size,
      totalBytes: file.size,
      loadedBytes: 0,
      previewUrl: previewUrl ?? prev?.previewUrl,
      pendingFile: file,
      operationId,
      updatedAt: Date.now(),
    });
    this.emit();
    return operationId;
  }

  markValidating(placeholderId: string, operationId: string): void {
    const cur = this.entries.get(placeholderId);
    if (!cur || cur.operationId !== operationId) return;
    this.entries.set(placeholderId, { ...cur, state: 'VALIDATING', updatedAt: Date.now() });
    this.emit();
  }

  markUploading(placeholderId: string, operationId: string, promise: Promise<unknown>): void {
    const cur = this.entries.get(placeholderId);
    if (!cur || cur.operationId !== operationId) return;
    this.entries.set(placeholderId, {
      ...cur,
      state: cur.state === 'RETRYING' ? 'RETRYING' : 'UPLOADING',
      error: undefined,
      errorCategory: undefined,
      updatedAt: Date.now(),
    });
    this.activePromises.set(placeholderId, promise);
    void promise
      .finally(() => {
        if (this.activePromises.get(placeholderId) === promise) {
          this.activePromises.delete(placeholderId);
        }
      })
      .catch(() => undefined);
    this.emit();
  }

  updateProgress(
    placeholderId: string,
    operationId: string,
    loadedBytes: number,
    totalBytes?: number,
  ): void {
    const cur = this.entries.get(placeholderId);
    if (!cur || cur.operationId !== operationId) return;
    const total = totalBytes ?? cur.totalBytes ?? cur.fileSize;
    const reachedEnd = Boolean(total && loadedBytes >= total);
    this.entries.set(placeholderId, {
      ...cur,
      loadedBytes,
      totalBytes: total,
      state: reachedEnd && cur.state === 'UPLOADING' ? 'PROCESSING' : cur.state,
      updatedAt: Date.now(),
    });
    this.emit();
  }

  markProcessing(placeholderId: string, operationId: string): void {
    const cur = this.entries.get(placeholderId);
    if (!cur || cur.operationId !== operationId) return;
    this.entries.set(placeholderId, { ...cur, state: 'PROCESSING', updatedAt: Date.now() });
    this.emit();
  }

  markAssetCreated(placeholderId: string, operationId: string, assetId: string): void {
    const cur = this.entries.get(placeholderId);
    if (!cur || cur.operationId !== operationId) return;
    this.activePromises.delete(placeholderId);
    this.entries.set(placeholderId, {
      ...cur,
      state: 'ASSET_CREATED',
      assetId,
      error: undefined,
      errorCategory: undefined,
      pendingFile: undefined,
      updatedAt: Date.now(),
    });
    this.emit();
  }

  markAttached(placeholderId: string, assetId: string): void {
    const cur = this.entries.get(placeholderId);
    this.entries.set(placeholderId, {
      ...cur,
      placeholderId,
      state: 'ATTACHED_TO_DOCUMENT',
      assetId,
      operationId: cur?.operationId ?? `${placeholderId}-attached`,
      updatedAt: Date.now(),
    });
    this.emit();
  }

  markSavingDesign(): void {
    let changed = false;
    for (const [id, entry] of this.entries.entries()) {
      if (entry.state === 'ATTACHED_TO_DOCUMENT' || entry.state === 'ASSET_CREATED') {
        this.entries.set(id, { ...entry, state: 'SAVING_DESIGN', updatedAt: Date.now() });
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  markFailed(
    placeholderId: string,
    operationId: string,
    error: string,
    errorCategory: UploadErrorCategory = 'unknown',
  ): void {
    const cur = this.entries.get(placeholderId);
    if (!cur || cur.operationId !== operationId) return;
    this.activePromises.delete(placeholderId);
    this.entries.set(placeholderId, {
      ...cur,
      state: 'FAILED',
      error,
      errorCategory,
      updatedAt: Date.now(),
    });
    this.emit();
  }

  markAllAttachedPersisted(): void {
    let changed = false;
    for (const [id, entry] of this.entries.entries()) {
      if (
        entry.state === 'SAVING_DESIGN' ||
        entry.state === 'ATTACHED_TO_DOCUMENT' ||
        entry.state === 'ASSET_CREATED'
      ) {
        if (entry.previewUrl && entry.previewUrl.startsWith('blob:')) {
          try {
            URL.revokeObjectURL(entry.previewUrl);
          } catch {
            // ignore
          }
        }
        this.entries.set(id, {
          ...entry,
          state: 'COMPLETED',
          previewUrl: undefined,
          updatedAt: Date.now(),
        });
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  hasPendingUploads(): boolean {
    for (const entry of this.entries.values()) {
      if (
        entry.state === 'SELECTED' ||
        entry.state === 'VALIDATING' ||
        entry.state === 'UPLOADING' ||
        entry.state === 'PROCESSING' ||
        entry.state === 'GRIDFS_STORED' ||
        entry.state === 'ASSET_CREATED' ||
        entry.state === 'RETRYING'
      ) {
        return true;
      }
    }
    return false;
  }

  hasFailedUploads(): boolean {
    for (const entry of this.entries.values()) {
      if (entry.state === 'FAILED') {
        return true;
      }
    }
    return false;
  }

  async waitForPendingUploads(): Promise<void> {
    while (this.activePromises.size > 0) {
      await Promise.allSettled(Array.from(this.activePromises.values()));
    }
  }

  dispose(): void {
    for (const entry of this.entries.values()) {
      if (entry.previewUrl && entry.previewUrl.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(entry.previewUrl);
        } catch {
          // ignore
        }
      }
    }
    this.entries.clear();
    this.activePromises.clear();
    this.listeners.clear();
  }
}
