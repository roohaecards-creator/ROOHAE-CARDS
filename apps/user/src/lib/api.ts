/**
 * FILE PURPOSE:
 * End-user client API network configuration and authentication store initialization.
 *
 * MAIN RESPONSIBILITY:
 * Sets up the Axios API client configured with proactive & single-flight token refresh,
 * HttpOnly cookie credentials, user auth persistence ('roohae-user-auth'), and non-destructive
 * session-expired signaling so active Editor work is never discarded on redirect.
 *
 * CONNECTED SYSTEMS:
 * - packages/ui/src/lib/api.ts (createApiClient)
 * - packages/ui/src/lib/auth-store.ts (createAuthStore)
 * - apps/api (HTTP backend server)
 */

'use client';

import { auditedHardRedirect, createApiClient, createAuthStore } from '@roohae/ui';

export const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export const useAuthStore = createAuthStore('roohae-user-auth');

function isInEditorRoute(): boolean {
  if (typeof window === 'undefined') return false;
  const p = window.location.pathname;
  return p.startsWith('/editor/') || p.startsWith('/design/') || p.startsWith('/admin/editor/');
}

export const api = createApiClient(API_BASE_URL, {
  scope: 'user',
  getTokens: () => useAuthStore.getState().tokens,
  setTokens: (tokens) => useAuthStore.getState().setTokens(tokens),
  onSessionExpired: () => {
    const store = useAuthStore.getState();
    store.markSessionExpired();
    // Inside an active editor, keep the canvas intact and show the in-place re-auth modal
    // instead of wiping state with a hard navigation reload.
    if (typeof window !== 'undefined' && !isInEditorRoute()) {
      store.clear();
      auditedHardRedirect('/login', {
        trigger: 'auth_refresh_failed',
        source: 'apps/user/src/lib/api.ts',
        reason: 'User session expired outside editor',
      });
    }
  },
});
