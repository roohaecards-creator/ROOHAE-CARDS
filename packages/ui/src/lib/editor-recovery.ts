'use client';

/**
 * FILE PURPOSE:
 * Unsaved design recovery storage (IndexedDB primary + localStorage fallback)
 * and background session keep-alive helpers for Editors.
 *
 * MAIN RESPONSIBILITY:
 * Persists emergency unsaved design drafts asynchronously in IndexedDB so large
 * designs and multi-tab sessions never fail due to 5MB localStorage limits or block
 * drag frames, restores drafts safely with revision comparisons, and keeps tokens fresh.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/api.ts (RoohaeApiClient.ensureFreshAccessToken)
 * - apps/user/src/components/ProjectEditor.tsx
 * - apps/admin/src/app/editor/[templateId]/page.tsx
 */

import { useEffect } from 'react';
import type { RoohaeApiClient } from './api';
import type { EditorRecoveryDraft } from './recovery-logic';

export {
  evaluateRecoveryDraft,
  type EditorRecoveryDraft,
  type RecoveryDecision,
  type RecoveryDocumentType,
} from './recovery-logic';

const RECOVERY_PREFIX = 'roohae_editor_recovery:';
const IDB_NAME = 'roohae_recovery_db';
const IDB_STORE = 'drafts';
const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000;

function openRecoveryDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof window.indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(key: string, draft: EditorRecoveryDraft): Promise<void> {
  const db = await openRecoveryDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({ key, draft });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

async function idbGet(key: string): Promise<EditorRecoveryDraft | null> {
  const db = await openRecoveryDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        db.close();
        const record = req.result as { draft?: EditorRecoveryDraft } | undefined;
        resolve(record?.draft ?? null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openRecoveryDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

export function saveEditorRecoveryDraft(key: string, draft: EditorRecoveryDraft): void {
  if (typeof window === 'undefined' || !key) return;
  // Asynchronous IndexedDB primary write (high quota, zero drag jank)
  void idbPut(key, draft);
  // Best-effort lightweight synchronous fallback in localStorage
  try {
    window.localStorage.setItem(`${RECOVERY_PREFIX}${key}`, JSON.stringify(draft));
  } catch {
    // Ignore localStorage quota overflow — IndexedDB stores large documents reliably.
  }
}

export function loadEditorRecoveryDraft(key: string): EditorRecoveryDraft | null {
  if (typeof window === 'undefined' || !key) return null;
  try {
    const raw = window.localStorage.getItem(`${RECOVERY_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as EditorRecoveryDraft;
    if (parsed && parsed.document && typeof parsed.savedAt === 'number') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/** Load newest recovery draft across IndexedDB and localStorage fallback. */
export async function loadBestRecoveryDraft(key: string): Promise<EditorRecoveryDraft | null> {
  const lsDraft = loadEditorRecoveryDraft(key);
  const idbDraft = await idbGet(key);
  if (!idbDraft) return lsDraft;
  if (!lsDraft) return idbDraft;
  return idbDraft.savedAt >= lsDraft.savedAt ? idbDraft : lsDraft;
}

export function clearEditorRecoveryDraft(key: string): void {
  if (typeof window === 'undefined' || !key) return;
  void idbDelete(key);
  try {
    window.localStorage.removeItem(`${RECOVERY_PREFIX}${key}`);
  } catch {
    // Ignore storage cleanup errors.
  }
}

/**
 * Keeps the access token fresh while an editor tab remains open for long sessions
 * by refreshing proactively on focus, visibility restore, and every 4 minutes.
 */
export function useSessionKeepAlive(apiClient: RoohaeApiClient, active = true): void {
  useEffect(() => {
    if (!active || typeof window === 'undefined') return;

    const ping = () => {
      void apiClient.ensureFreshAccessToken().catch(() => undefined);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') ping();
    };

    const timer = window.setInterval(ping, KEEPALIVE_INTERVAL_MS);
    window.addEventListener('focus', ping);
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', ping);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [apiClient, active]);
}
