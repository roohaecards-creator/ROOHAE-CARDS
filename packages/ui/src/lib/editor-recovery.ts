'use client';

/**
 * FILE PURPOSE:
 * Unsaved design recovery storage and background session keep-alive helpers for Editors.
 *
 * MAIN RESPONSIBILITY:
 * Persists emergency unsaved design drafts locally if autosave fails or a session expires,
 * restores unsaved drafts cleanly on editor mount, and proactively refreshes access tokens
 * during prolonged open editor sessions.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/api.ts (RoohaeApiClient.ensureFreshAccessToken)
 * - apps/user/src/components/ProjectEditor.tsx
 * - apps/admin/src/app/editor/[templateId]/page.tsx
 */

import { useEffect } from 'react';
import type { DesignDocument } from '@roohae/shared';
import type { RoohaeApiClient } from './api';

export interface EditorRecoveryDraft {
  title: string;
  document: DesignDocument;
  savedAt: number;
}

const RECOVERY_PREFIX = 'roohae_editor_recovery:';
const KEEPALIVE_INTERVAL_MS = 4 * 60 * 1000;

export function saveEditorRecoveryDraft(key: string, draft: EditorRecoveryDraft): void {
  if (typeof window === 'undefined' || !key) return;
  try {
    window.localStorage.setItem(`${RECOVERY_PREFIX}${key}`, JSON.stringify(draft));
  } catch {
    // Ignore quota errors on local recovery cache.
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

export function clearEditorRecoveryDraft(key: string): void {
  if (typeof window === 'undefined' || !key) return;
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
