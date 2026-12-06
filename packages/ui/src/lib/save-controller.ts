/**
 * FILE PURPOSE:
 * Centralized, framework-free serialized save, revision-control, offline/retry,
 * and two-stage thumbnail sync engine.
 *
 * MAIN RESPONSIBILITY:
 * Coordinates debounced autosave (~1s inactivity + ~5s max-wait), serialized
 * in-flight requests with follow-up coalescing, stale response rejection,
 * 409 revision conflict pausing/recovery, 429/5xx/offline resilience, and
 * revision-bound post-save thumbnail uploads that never invalidate confirmed
 * document saves.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/save-manager.ts (React hook wrapper)
 * - packages/shared/src/constants.ts (AUTOSAVE_DEBOUNCE_MS, AUTOSAVE_MAX_WAIT_MS)
 * - apps/api/src/tests/save-persistence.test.ts (unit-tested in Node)
 */

import { AUTOSAVE_DEBOUNCE_MS, AUTOSAVE_MAX_WAIT_MS } from '@roohae/shared';

export type SaveStatus = 'saved' | 'saving' | 'dirty' | 'error' | 'offline';

export type SaveLifecycleState =
  | 'INITIALIZING'
  | 'READY'
  | 'DIRTY'
  | 'SCHEDULED'
  | 'SAVING'
  | 'SAVED'
  | 'RETRYING'
  | 'OFFLINE'
  | 'AUTH_REFRESHING'
  | 'SESSION_RECOVERY'
  | 'CONFLICT'
  | 'FAILED'
  | 'DISPOSED';

export interface SaveDiagnosticEvent {
  timestamp: number;
  sessionId: string;
  correlationId?: string;
  documentId?: string;
  documentType?: 'template' | 'project';
  state: SaveLifecycleState;
  localSeq: number;
  savedSeq: number;
  serverRevision: number | null;
  inFlightRevision: number | null;
  queueLength: number;
  errorCategory?: 'network' | 'auth' | 'conflict' | 'rate_limit' | 'server' | 'validation' | 'unknown';
  statusCode?: number;
}

export interface SaveConflictInfo {
  serverRevision: number;
  updatedAt?: string;
  message: string;
}

export interface SaveStateSnapshot {
  status: SaveStatus;
  lifecycleState: SaveLifecycleState;
  sessionId: string;
  documentId?: string;
  documentType?: 'template' | 'project';
  localSeq: number;
  savedSeq: number;
  serverRevision: number | null;
  pendingRevision: number | null;
  inFlightRevision: number | null;
  lastSavedAt: number | null;
  lastError: string | null;
  conflict: SaveConflictInfo | null;
  hasUnsavedChanges: boolean;
  isDirty: boolean;
  isSaving: boolean;
  hasSaveError: boolean;
  thumbnailPending: boolean;
  thumbnailRevision: number | null;
}

export interface SavePerformArgs {
  seq: number;
  withThumbnail: boolean;
  expectedRevision: number | null;
  manual: boolean;
  correlationId: string;
}

export interface SavePerformResult {
  revision: number;
  updatedAt?: string;
}

export interface SaveControllerHandlers {
  performSave: (args: SavePerformArgs) => Promise<SavePerformResult>;
  /** Optional stage-2 thumbnail upload tied strictly to the confirmed document revision. */
  syncThumbnail?: (args: { revision: number }) => Promise<void>;
  onDraftBackup?: (seq: number, serverRevision: number | null) => void;
  onDraftClear?: () => void;
  onSuccessMessage?: (message: string) => void;
  onErrorMessage?: (message: string) => void;
  onDiagnostic?: (event: SaveDiagnosticEvent) => void;
  shouldSkipRetry?: (err: unknown) => boolean;
  /** Return true while pointer dragging/scaling/rotating is active to defer background serialization. */
  shouldDeferAutosave?: () => boolean;
  /** Return true when browser reports offline connectivity. */
  isOffline?: () => boolean;
  /** Return true when any required asset/image upload is still in flight. */
  hasPendingUploads?: () => boolean;
  /** Return true when any required asset/image upload failed and needs retry. */
  hasFailedUploads?: () => boolean;
  /** Wait for all active asset/image uploads to finish before serializing and saving. */
  waitForPendingUploads?: () => Promise<void>;
}

export interface SaveControllerOptions {
  documentId?: string;
  documentType?: 'template' | 'project';
  debounceMs?: number;
  maxWaitMs?: number;
  retryDelaysMs?: number[];
  maxAutoRetries?: number;
  handlers: SaveControllerHandlers;
}

type Listener = (snapshot: SaveStateSnapshot) => void;

const DEFAULT_RETRY_DELAYS_MS = [1500, 3500, 7500, 15000];
const DEFAULT_MAX_AUTO_RETRIES = 4;

function getHttpStatus(err: unknown): number | undefined {
  return (err as { response?: { status?: number } })?.response?.status;
}

function getRetryAfterMs(err: unknown): number | null {
  const headers = (err as { response?: { headers?: Record<string, string | undefined> } })?.response?.headers;
  const raw = headers?.['retry-after'];
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.min(secs * 1000, 30_000);
  }
  return null;
}

function getConflictDetails(err: unknown): { serverRevision?: number; updatedAt?: string; message?: string } {
  const res = (err as {
    response?: {
      data?: {
        error?: {
          message?: string;
          details?: { serverRevision?: number; updatedAt?: string };
        };
      };
    };
  })?.response;
  return {
    serverRevision: res?.data?.error?.details?.serverRevision,
    updatedAt: res?.data?.error?.details?.updatedAt,
    message: res?.data?.error?.message,
  };
}

function getErrorMessage(err: unknown): string {
  const apiMsg = (err as { response?: { data?: { error?: { message?: string } } } })?.response?.data
    ?.error?.message;
  if (apiMsg) return apiMsg;
  if (err instanceof Error && err.message) return err.message;
  return 'Could not save changes';
}

export class SaveController {
  private readonly sessionId: string;
  private readonly documentId?: string;
  private readonly documentType?: 'template' | 'project';
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly retryDelaysMs: number[];
  private readonly maxAutoRetries: number;
  private handlers: SaveControllerHandlers;

  private status: SaveStatus = 'saved';
  private lifecycleState: SaveLifecycleState = 'INITIALIZING';
  private localSeq = 0;
  private savedSeq = 0;
  private lastThumbnailSeq = -1;
  private lastThumbnailRevision = -1;
  private pendingThumbnailRevision: number | null = null;
  private serverRevision: number | null = null;
  private inFlightRevision: number | null = null;
  private lastSavedAt: number | null = null;
  private lastError: string | null = null;
  private conflict: SaveConflictInfo | null = null;
  private offline = false;

  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private backupTimer: ReturnType<typeof setTimeout> | null = null;
  private thumbnailRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAttempt = 0;

  private inFlightPromise: Promise<boolean> | null = null;
  private queued: {
    manual: boolean;
    withThumbnail: boolean;
    resolvers: Array<(ok: boolean) => void>;
  } | null = null;
  private destroyed = false;
  private readonly listeners = new Set<Listener>();

  constructor(options: SaveControllerOptions) {
    this.sessionId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sess_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.documentId = options.documentId;
    this.documentType = options.documentType;
    this.debounceMs = options.debounceMs ?? AUTOSAVE_DEBOUNCE_MS;
    this.maxWaitMs = options.maxWaitMs ?? AUTOSAVE_MAX_WAIT_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.maxAutoRetries = options.maxAutoRetries ?? DEFAULT_MAX_AUTO_RETRIES;
    this.handlers = options.handlers;
    this.offline = Boolean(options.handlers.isOffline?.());
    this.lifecycleState = this.offline ? 'OFFLINE' : 'INITIALIZING';
  }

  isDisposed(): boolean {
    return this.destroyed;
  }

  setAuthState(authState: 'ready' | 'refreshing' | 'recovery'): void {
    if (this.destroyed) return;
    if (authState === 'refreshing') {
      this.transitionLifecycle('AUTH_REFRESHING');
    } else if (authState === 'recovery') {
      this.transitionLifecycle('SESSION_RECOVERY');
    } else if (
      this.lifecycleState === 'AUTH_REFRESHING' ||
      this.lifecycleState === 'SESSION_RECOVERY'
    ) {
      this.transitionLifecycle(this.localSeq > this.savedSeq ? 'DIRTY' : 'READY');
      this.retryIfNeeded();
    }
  }

  setHandlers(handlers: SaveControllerHandlers): void {
    this.handlers = handlers;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private transitionLifecycle(
    next: SaveLifecycleState,
    diag?: {
      correlationId?: string;
      errorCategory?: SaveDiagnosticEvent['errorCategory'];
      statusCode?: number;
    },
  ): void {
    this.lifecycleState = next;
    this.handlers.onDiagnostic?.({
      timestamp: Date.now(),
      sessionId: this.sessionId,
      correlationId: diag?.correlationId,
      documentId: this.documentId,
      documentType: this.documentType,
      state: next,
      localSeq: this.localSeq,
      savedSeq: this.savedSeq,
      serverRevision: this.serverRevision,
      inFlightRevision: this.inFlightRevision,
      queueLength: this.queued ? this.queued.resolvers.length + 1 : this.inFlightPromise ? 1 : 0,
      errorCategory: diag?.errorCategory,
      statusCode: diag?.statusCode,
    });
  }

  getSnapshot(): SaveStateSnapshot {
    const pendingUploads = Boolean(this.handlers.hasPendingUploads?.());
    const failedUploads = Boolean(this.handlers.hasFailedUploads?.());
    const isDirty = this.localSeq > this.savedSeq || pendingUploads || failedUploads;
    const effectiveStatus: SaveStatus =
      this.status === 'saved' && pendingUploads
        ? 'saving'
        : this.status === 'saved' && failedUploads
          ? 'error'
          : this.status === 'saved' && isDirty
            ? 'dirty'
            : this.status;
    return {
      status: effectiveStatus,
      lifecycleState: this.lifecycleState,
      sessionId: this.sessionId,
      documentId: this.documentId,
      documentType: this.documentType,
      localSeq: this.localSeq,
      savedSeq: this.savedSeq,
      serverRevision: this.serverRevision,
      pendingRevision: isDirty ? this.localSeq : null,
      inFlightRevision: this.inFlightRevision,
      lastSavedAt: this.lastSavedAt,
      lastError:
        effectiveStatus === 'error' && !this.lastError && failedUploads
          ? 'Image upload failed — retry before saving'
          : this.lastError,
      conflict: this.conflict ? { ...this.conflict } : null,
      hasUnsavedChanges: isDirty,
      isDirty,
      isSaving: this.status === 'saving' || Boolean(this.inFlightPromise) || pendingUploads,
      hasSaveError: effectiveStatus === 'error',
      thumbnailPending: this.pendingThumbnailRevision !== null,
      thumbnailRevision: this.lastThumbnailRevision,
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const l of this.listeners) l(snap);
  }

  private clearTimers(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.backupTimer) {
      clearTimeout(this.backupTimer);
      this.backupTimer = null;
    }
    if (this.thumbnailRetryTimer) {
      clearTimeout(this.thumbnailRetryTimer);
      this.thumbnailRetryTimer = null;
    }
  }

  /**
   * Synchronize the baseline server revision from an initial fetch or explicit reload.
   * Only initializes if unset unless `forceReset` is passed (e.g. conflict reload).
   */
  syncServerRevision(revision: number, opts: { forceReset?: boolean; updatedAt?: string } = {}): void {
    if (this.serverRevision !== null && !opts.forceReset) return;
    this.serverRevision = revision;
    if (opts.forceReset) {
      this.clearTimers();
      this.savedSeq = this.localSeq;
      this.lastThumbnailSeq = this.localSeq;
      this.lastThumbnailRevision = revision;
      this.pendingThumbnailRevision = null;
      this.status = this.offline ? 'offline' : 'saved';
      this.conflict = null;
      this.lastError = null;
      this.retryAttempt = 0;
      if (opts.updatedAt) {
        const parsed = Date.parse(opts.updatedAt);
        if (!Number.isNaN(parsed)) this.lastSavedAt = parsed;
      }
      this.handlers.onDraftClear?.();
      this.transitionLifecycle(this.offline ? 'OFFLINE' : 'READY');
      this.emit();
    } else {
      if (opts.updatedAt && this.lastSavedAt === null) {
        const parsed = Date.parse(opts.updatedAt);
        if (!Number.isNaN(parsed)) this.lastSavedAt = parsed;
      }
      if (this.lifecycleState === 'INITIALIZING') {
        this.transitionLifecycle(this.offline ? 'OFFLINE' : 'READY');
      }
      this.emit();
    }
  }

  /** Update browser online/offline state cleanly and resume queued saves on reconnect. */
  setOffline(offline: boolean): void {
    if (this.destroyed || this.offline === offline) return;
    this.offline = offline;
    if (offline) {
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      if (!this.inFlightPromise && (this.localSeq > this.savedSeq || this.status === 'error')) {
        this.status = 'offline';
        this.transitionLifecycle('OFFLINE');
        this.handlers.onDraftBackup?.(this.localSeq, this.serverRevision);
        this.emit();
      } else if (!this.inFlightPromise) {
        this.transitionLifecycle('OFFLINE');
      }
    } else {
      this.retryAttempt = 0;
      if (this.status === 'offline' || this.status === 'error' || this.localSeq > this.savedSeq) {
        void this.flush({ manual: false, withThumbnail: false });
      }
    }
  }

  /** Record a genuine document or metadata modification and schedule debounced autosave. */
  markDirty(editorSeq?: number): void {
    if (this.destroyed) return;
    this.localSeq =
      editorSeq !== undefined ? Math.max(this.localSeq + 1, editorSeq) : this.localSeq + 1;
    this.lastError = null;
    this.retryAttempt = 0;
    this.offline = Boolean(this.handlers.isOffline?.());

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    // Defer recovery backup off immediate drag frames.
    if (this.handlers.onDraftBackup) {
      if (this.backupTimer) clearTimeout(this.backupTimer);
      const seqSnapshot = this.localSeq;
      const revSnapshot = this.serverRevision;
      this.backupTimer = setTimeout(() => {
        this.backupTimer = null;
        if (!this.destroyed && !this.handlers.shouldDeferAutosave?.()) {
          this.handlers.onDraftBackup?.(seqSnapshot, revSnapshot);
        }
      }, 350);
    }

    if (!this.inFlightPromise) {
      this.status = this.offline ? 'offline' : 'dirty';
      this.transitionLifecycle(this.offline ? 'OFFLINE' : 'DIRTY');
    }
    this.emit();

    if (this.conflict || this.offline) return;

    const scheduleDeferredRetry = () => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(runAutoFlush, 300);
    };

    const runAutoFlush = () => {
      this.debounceTimer = null;
      if (this.destroyed || this.conflict || this.offline) return;
      if (this.handlers.shouldDeferAutosave?.()) {
        scheduleDeferredRetry();
        return;
      }
      void this.flush({ manual: false, withThumbnail: false });
    };

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(runAutoFlush, this.debounceMs);
    if (!this.inFlightPromise) {
      this.transitionLifecycle('SCHEDULED');
    }

    if (!this.maxWaitTimer) {
      this.maxWaitTimer = setTimeout(() => {
        this.maxWaitTimer = null;
        if (this.localSeq > this.savedSeq && !this.conflict && !this.offline) {
          if (this.handlers.shouldDeferAutosave?.()) {
            scheduleDeferredRetry();
            return;
          }
          void this.flush({ manual: false, withThumbnail: false });
        }
      }, this.maxWaitMs);
    }
  }

  /**
   * Flush any pending edits immediately through the serialized save queue.
   */
  flush(opts: { manual?: boolean; withThumbnail?: boolean } = {}): Promise<boolean> {
    if (this.destroyed) return Promise.resolve(false);

    const manual = Boolean(opts.manual);
    const withThumbnail = Boolean(opts.withThumbnail);

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.backupTimer) {
      clearTimeout(this.backupTimer);
      this.backupTimer = null;
    }

    if (this.conflict && !manual) {
      return Promise.resolve(false);
    }

    this.offline = Boolean(this.handlers.isOffline?.());
    if (this.offline && !manual) {
      if (this.localSeq > this.savedSeq) {
        this.status = 'offline';
        this.handlers.onDraftBackup?.(this.localSeq, this.serverRevision);
        this.emit();
      }
      return Promise.resolve(false);
    }

    const needsDocSave = this.localSeq > this.savedSeq || (manual && this.status === 'error');
    const needsThumbSync =
      (withThumbnail && this.lastThumbnailSeq < this.localSeq) ||
      this.pendingThumbnailRevision !== null;

    if (!manual && !needsDocSave && !needsThumbSync) {
      return Promise.resolve(true);
    }

    if (this.inFlightPromise) {
      return new Promise<boolean>((resolve) => {
        if (!this.queued) {
          this.queued = { manual, withThumbnail, resolvers: [resolve] };
        } else {
          this.queued.manual = this.queued.manual || manual;
          this.queued.withThumbnail = this.queued.withThumbnail || withThumbnail;
          this.queued.resolvers.push(resolve);
        }
      });
    }

    let settledSync = false;
    const loop = this.runLoop(manual, withThumbnail).finally(() => {
      settledSync = true;
      if (this.inFlightPromise === loop) {
        this.inFlightPromise = null;
      }
    });
    if (!settledSync) {
      this.inFlightPromise = loop;
    }
    return loop;
  }

  private async runThumbnailSync(targetRevision: number): Promise<boolean> {
    if (!this.handlers.syncThumbnail) return true;
    try {
      await this.handlers.syncThumbnail({ revision: targetRevision });
      if (this.destroyed) return false;
      this.lastThumbnailRevision = Math.max(this.lastThumbnailRevision, targetRevision);
      if (this.pendingThumbnailRevision === targetRevision) {
        this.pendingThumbnailRevision = null;
      }
      this.emit();
      return true;
    } catch (err) {
      if (this.destroyed) return false;
      const code = getHttpStatus(err);
      // 409 means a newer document revision already replaced targetRevision — stop retrying old thumbnail.
      if (code === 409) {
        if (this.pendingThumbnailRevision === targetRevision) {
          this.pendingThumbnailRevision = null;
        }
        this.emit();
        return true;
      }
      // Retain durable Saved state and schedule separate thumbnail retry.
      this.pendingThumbnailRevision = targetRevision;
      this.emit();
      if (!this.offline && !this.handlers.shouldSkipRetry?.(err)) {
        if (this.thumbnailRetryTimer) clearTimeout(this.thumbnailRetryTimer);
        this.thumbnailRetryTimer = setTimeout(() => {
          this.thumbnailRetryTimer = null;
          if (
            !this.destroyed &&
            !this.offline &&
            this.pendingThumbnailRevision !== null &&
            this.pendingThumbnailRevision === this.serverRevision &&
            !this.inFlightPromise
          ) {
            void this.runThumbnailSync(this.pendingThumbnailRevision);
          }
        }, 4000);
      }
      return false;
    }
  }

  private async runLoop(initialManual: boolean, initialWithThumb: boolean): Promise<boolean> {
    let runManual = initialManual;
    let runThumb = initialWithThumb;
    let currentWaiters: Array<(ok: boolean) => void> = [];
    let finalSuccess = true;

    try {
      while (!this.destroyed) {
        const seqAtStart = this.localSeq;
        const usesTwoStageThumb = Boolean(this.handlers.syncThumbnail);
        const includeInlineThumb =
          !usesTwoStageThumb && (runThumb || runManual || this.lastThumbnailSeq < seqAtStart);
        const shouldSyncStage2Thumb =
          usesTwoStageThumb && (runThumb || runManual || this.lastThumbnailSeq < seqAtStart);

        // If only a previously failed thumbnail retry is pending (no doc edits), run stage 2 only.
        if (
          seqAtStart === this.savedSeq &&
          this.status === 'saved' &&
          usesTwoStageThumb &&
          this.pendingThumbnailRevision !== null &&
          !runManual
        ) {
          await this.runThumbnailSync(this.pendingThumbnailRevision);
          finalSuccess = true;
          break;
        }

        const correlationId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `corr_${Date.now()}_${seqAtStart}`;
        this.inFlightRevision = seqAtStart;
        this.status = 'saving';
        this.lastError = null;
        this.transitionLifecycle('SAVING', { correlationId });
        this.emit();

        try {
          if (this.handlers.hasPendingUploads?.() && this.handlers.waitForPendingUploads) {
            await this.handlers.waitForPendingUploads();
          }
          if (this.destroyed) return false;
          if (this.handlers.hasFailedUploads?.()) {
            this.inFlightRevision = null;
            this.status = 'error';
            this.lastError = 'An image upload failed. Retry the upload to save all changes.';
            this.transitionLifecycle('FAILED', { correlationId, errorCategory: 'validation' });
            this.emit();
            if (runManual) {
              this.handlers.onErrorMessage?.(this.lastError);
            }
            finalSuccess = false;
            break;
          }

          const result = await this.handlers.performSave({
            seq: seqAtStart,
            withThumbnail: includeInlineThumb,
            expectedRevision: this.serverRevision,
            manual: runManual,
            correlationId,
          });

          if (this.destroyed) return false;

          this.serverRevision = result.revision;
          this.savedSeq = Math.max(this.savedSeq, seqAtStart);
          this.conflict = null;
          this.retryAttempt = 0;

          if (includeInlineThumb) {
            this.lastThumbnailSeq = Math.max(this.lastThumbnailSeq, seqAtStart);
            this.lastThumbnailRevision = Math.max(this.lastThumbnailRevision, result.revision);
            this.pendingThumbnailRevision = null;
          }

          // Stage 2: Sync thumbnail tied to confirmed document revision (without rolling back doc save on error).
          if (shouldSyncStage2Thumb && !this.destroyed && this.localSeq === this.savedSeq) {
            const thumbOk = await this.runThumbnailSync(result.revision);
            if (thumbOk) {
              this.lastThumbnailSeq = Math.max(this.lastThumbnailSeq, seqAtStart);
            }
          }

          const nextQueued = this.queued;
          this.queued = null;
          if (nextQueued) {
            currentWaiters.push(...nextQueued.resolvers);
          }

          const moreEditsPending = this.localSeq > this.savedSeq;
          const queuedManualOrThumb = Boolean(nextQueued?.manual || nextQueued?.withThumbnail);

          if (!moreEditsPending && !queuedManualOrThumb) {
            this.inFlightRevision = null;
            this.status = 'saved';
            this.lastSavedAt = Date.now();
            this.handlers.onDraftClear?.();
            this.transitionLifecycle('SAVED', { correlationId });
            this.emit();
            if (runManual) {
              this.handlers.onSuccessMessage?.('Design saved');
            }
            finalSuccess = true;
            break;
          }

          runManual = Boolean(nextQueued?.manual);
          runThumb = Boolean(nextQueued?.withThumbnail);
        } catch (err) {
          if (this.destroyed) return false;

          const statusCode = getHttpStatus(err);
          const nextQueued = this.queued;
          this.queued = null;
          if (nextQueued) {
            currentWaiters.push(...nextQueued.resolvers);
          }

          if (statusCode === 409) {
            const details = getConflictDetails(err);
            const message =
              details.message ||
              'This design was modified in another tab or session. Reload the latest version or overwrite with your changes.';
            this.conflict = {
              serverRevision: typeof details.serverRevision === 'number' ? details.serverRevision : -1,
              updatedAt: details.updatedAt,
              message,
            };
            this.inFlightRevision = null;
            this.status = 'error';
            this.lastError = message;
            this.clearTimers();
            this.handlers.onDraftBackup?.(this.localSeq, this.serverRevision);
            this.transitionLifecycle('CONFLICT', {
              correlationId,
              errorCategory: 'conflict',
              statusCode,
            });
            this.emit();
            finalSuccess = false;
            break;
          }

          const nowOffline = Boolean(this.handlers.isOffline?.());
          const message = nowOffline
            ? 'You are offline. Changes are backed up locally and will sync automatically.'
            : getErrorMessage(err);
          this.inFlightRevision = null;
          this.offline = nowOffline;
          this.status = nowOffline ? 'offline' : 'error';
          this.lastError = message;
          this.handlers.onDraftBackup?.(this.localSeq, this.serverRevision);

          const errorCategory: SaveDiagnosticEvent['errorCategory'] = nowOffline
            ? 'network'
            : statusCode === 401 || statusCode === 403
              ? 'auth'
              : statusCode === 429
                ? 'rate_limit'
                : statusCode && statusCode >= 500
                  ? 'server'
                  : statusCode && statusCode >= 400
                    ? 'validation'
                    : 'network';

          if (runManual) {
            this.handlers.onErrorMessage?.(message);
          }

          // Bounded recoverable retry on network, 429, 5xx, or non-expired 401 auth race.
          const transient = !statusCode || statusCode >= 500 || statusCode === 429 || statusCode === 401;
          const willRetry =
            !nowOffline &&
            transient &&
            this.retryAttempt < this.maxAutoRetries &&
            !this.handlers.shouldSkipRetry?.(err);

          this.transitionLifecycle(
            nowOffline
              ? 'OFFLINE'
              : willRetry
                ? 'RETRYING'
                : statusCode === 401
                  ? 'SESSION_RECOVERY'
                  : 'FAILED',
            { correlationId, errorCategory, statusCode },
          );
          this.emit();

          if (willRetry) {
            const delay =
              (statusCode === 429 ? getRetryAfterMs(err) : null) ??
              this.retryDelaysMs[Math.min(this.retryAttempt, this.retryDelaysMs.length - 1)] ??
              5000;
            this.retryAttempt += 1;
            this.retryTimer = setTimeout(() => {
              this.retryTimer = null;
              if (!this.destroyed && !this.conflict && !this.offline) {
                void this.flush({ manual: false, withThumbnail: false });
              }
            }, delay);
          }

          finalSuccess = false;
          break;
        }
      }
    } finally {
      this.inFlightPromise = null;
      this.inFlightRevision = null;
      for (const resolve of currentWaiters) {
        resolve(finalSuccess);
      }
      currentWaiters = [];
    }

    return finalSuccess;
  }

  /** Overwrite server after a 409 conflict by rebasing expectedRevision to latest server revision. */
  async resolveConflictOverwrite(latestServerRevision: number): Promise<boolean> {
    this.conflict = null;
    this.serverRevision = latestServerRevision;
    if (this.localSeq === this.savedSeq) {
      this.localSeq += 1;
    }
    return this.flush({ manual: true, withThumbnail: true });
  }

  /** Resume any pending saves/thumbnails when connectivity or tab visibility restores. */
  retryIfNeeded(): void {
    if (this.destroyed || this.conflict) return;
    this.offline = Boolean(this.handlers.isOffline?.());
    if (this.offline) {
      if (this.localSeq > this.savedSeq || this.status === 'error') {
        this.status = 'offline';
        this.emit();
      }
      return;
    }
    if (
      this.status === 'error' ||
      this.status === 'offline' ||
      this.localSeq > this.savedSeq ||
      this.pendingThumbnailRevision !== null
    ) {
      this.retryAttempt = 0;
      void this.flush({ manual: false, withThumbnail: this.pendingThumbnailRevision !== null });
    }
  }

  retryIfFailed(): void {
    this.retryIfNeeded();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.inFlightRevision = null;
    this.clearTimers();
    this.transitionLifecycle('DISPOSED');
    this.listeners.clear();
  }
}
