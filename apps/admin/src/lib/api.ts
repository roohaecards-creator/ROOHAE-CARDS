/**
 * FILE PURPOSE:
 * Administrative frontend API client configuration and authentication store initialization.
 *
 * MAIN RESPONSIBILITY:
 * Configures the Axios API client with proactive & single-flight token refresh,
 * HttpOnly cookie credentials, admin session persistence ('roohae-admin-auth'),
 * and non-destructive session-expired handling inside the template editor.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/api.ts (createApiClient)
 * - packages/ui/src/lib/auth-store.ts (createAuthStore)
 * - apps/api (backend HTTP endpoints at API_BASE_URL)
 */

'use client';

import { auditedHardRedirect, createApiClient, createAuthStore } from '@roohae/ui';

// ENVIRONMENT CONFIG:
// Target backend API base URL with fallback to local development port 4000.
export const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

// AUTH STORE:
// Zustand store persisting admin credentials under localStorage key 'roohae-admin-auth'.
export const useAuthStore = createAuthStore('roohae-admin-auth');

function isInEditorRoute(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.pathname.startsWith('/editor/');
}

export const api = createApiClient(API_BASE_URL, {
  scope: 'admin',
  getTokens: () => useAuthStore.getState().tokens,
  setTokens: (tokens) => useAuthStore.getState().setTokens(tokens),
  onSessionExpired: () => {
    const store = useAuthStore.getState();
    store.markSessionExpired();
    if (typeof window !== 'undefined' && !isInEditorRoute()) {
      store.clear();
      auditedHardRedirect('/login', {
        trigger: 'auth_refresh_failed',
        source: 'apps/admin/src/lib/api.ts',
        reason: 'Admin session expired outside editor',
      });
    }
  },
});
