'use client';

/**
 * FILE PURPOSE:
 * Factory for persisted client authentication Zustand stores.
 *
 * MAIN RESPONSIBILITY:
 * Manages user session state, JWT tokens (persisting accessToken while keeping refreshToken
 * in HttpOnly cookies in browsers), hydration state, session-expiry recovery state,
 * and localStorage persistence under isolated namespace keys (admin vs user).
 *
 * CONNECTED SYSTEMS:
 * - apps/admin/src/lib/api.ts (uses roohae-admin-auth storage key)
 * - apps/user/src/lib/api.ts (uses roohae-user-auth storage key)
 * - apps/admin & apps/user login pages and shells
 */

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { AuthTokens, User } from '@roohae/shared';

export interface AuthState {
  user: User | null;
  tokens: AuthTokens | null;
  /** True once persisted state has been rehydrated — gate route guards on this. */
  hydrated: boolean;
  /** True only when the refresh session genuinely expired or was revoked (not on network errors). */
  sessionExpired: boolean;
  setSession: (user: User, tokens: AuthTokens) => void;
  setTokens: (tokens: AuthTokens | null) => void;
  setUser: (user: User) => void;
  setHydrated: () => void;
  markSessionExpired: () => void;
  clear: () => void;
}

export type AuthStore = ReturnType<typeof createAuthStore>;

/**
 * Each app creates its own persisted auth store under a distinct key so an
 * admin and a user session can coexist in one browser.
 * Only user + short-lived accessToken are written to localStorage; refresh tokens
 * live in Secure HttpOnly cookies.
 */
export function createAuthStore(storageKey: string): ReturnType<typeof buildStore> {
  return buildStore(storageKey);
}

function buildStore(storageKey: string) {
  const store = create<AuthState>()(
    persist(
      (set) => ({
        user: null,
        tokens: null,
        hydrated: false,
        sessionExpired: false,
        setSession: (user, tokens) => set({ user, tokens, sessionExpired: false }),
        setTokens: (tokens) =>
          set((state) => ({
            tokens,
            sessionExpired: tokens ? false : state.sessionExpired,
          })),
        setUser: (user) => set({ user }),
        setHydrated: () => set({ hydrated: true }),
        markSessionExpired: () => set({ tokens: null, sessionExpired: true }),
        clear: () => set({ user: null, tokens: null, sessionExpired: false }),
      }),
      {
        name: storageKey,
        partialize: (s) => ({
          user: s.user,
          tokens: s.tokens ? { accessToken: s.tokens.accessToken, refreshToken: '' } : null,
        }),
        onRehydrateStorage: () => (state) => {
          state?.setHydrated();
        },
      },
    ),
  );

  // Sync refreshed access tokens & re-authenticated sessions across open browser tabs.
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => {
      if (e.key !== storageKey || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue) as {
          state?: { user?: User | null; tokens?: AuthTokens | null };
        };
        if (parsed?.state?.tokens?.accessToken) {
          store.setState({
            ...(parsed.state.user ? { user: parsed.state.user } : {}),
            tokens: parsed.state.tokens,
            sessionExpired: false,
          });
        }
      } catch {
        // Ignore malformed cross-tab storage payloads.
      }
    });
  }

  return store;
}
