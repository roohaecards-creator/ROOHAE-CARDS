/**
 * FILE PURPOSE:
 * Central Axios API HTTP client factory with proactive & reactive single-flight token refresh.
 *
 * MAIN RESPONSIBILITY:
 * Automatically injects Bearer JWT access tokens, proactively refreshes expiring tokens before
 * requests fire, deduplicates concurrent 401 refresh calls via single-flight locking,
 * uses HttpOnly refresh cookies with CSRF headers, preserves sessions on transient network/5xx
 * errors, and exposes clean logout & keep-alive helpers.
 *
 * CONNECTED SYSTEMS:
 * - apps/admin/src/lib/api.ts
 * - apps/user/src/lib/api.ts
 * - apps/api/src/modules/auth/*
 */

import axios, { AxiosError, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import type { ApiFailure, AuthTokens } from '@roohae/shared';

export interface TokenStore {
  getTokens(): AuthTokens | null;
  setTokens(tokens: AuthTokens | null): void;
  onSessionExpired(): void;
  onTokensRefreshed?: (tokens: AuthTokens) => void;
  scope?: 'user' | 'admin';
}

export interface RoohaeApiClient extends AxiosInstance {
  /** Ensures a valid non-expiring access token (single-flight); returns null only on auth rejection. */
  ensureFreshAccessToken(): Promise<AuthTokens | null>;
  /** Revokes the refresh session on the backend and clears local state. */
  logoutSession(): Promise<void>;
}

const REFRESH_LEEWAY_MS = 60_000;

function decodeJwtExpMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = base64.length % 4 === 0 ? '' : '='.repeat(4 - (base64.length % 4));
    const jsonStr =
      typeof atob === 'function'
        ? atob(base64 + pad)
        : Buffer.from(base64 + pad, 'base64').toString('utf8');
    const payload = JSON.parse(jsonStr) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function isAuthEndpoint(url?: string): boolean {
  if (!url) return false;
  return (
    url.includes('/auth/login') ||
    url.includes('/auth/register') ||
    url.includes('/auth/refresh') ||
    url.includes('/auth/logout')
  );
}

function extractTokensFromRefreshPayload(payload: unknown): AuthTokens | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const data = (root.data ?? root) as Record<string, unknown>;
  const nested = (data.tokens ?? data) as Record<string, unknown>;
  const accessToken = nested.accessToken;
  const refreshToken = nested.refreshToken;
  if (typeof accessToken !== 'string' || !accessToken) return null;
  return {
    accessToken,
    refreshToken: typeof refreshToken === 'string' ? refreshToken : '',
  };
}

/**
 * Axios client with proactive expiry refresh, single-flight concurrent 401
 * refresh-token rotation, HttpOnly cookie credentials, and transient-error safety.
 */
export function createApiClient(baseURL: string, store: TokenStore): RoohaeApiClient {
  const normalizedBase = baseURL.replace(/\/$/, '');
  const scope = store.scope ?? 'user';
  const client = axios.create({
    baseURL: `${normalizedBase}/api/v1`,
    withCredentials: true,
    timeout: 20_000,
  }) as RoohaeApiClient;

  let refreshing: Promise<AuthTokens | null> | null = null;
  let lastSessionRejection: unknown = null;

  async function executeRefresh(): Promise<AuthTokens | null> {
    const current = store.getTokens();
    try {
      const body = current?.refreshToken ? { refreshToken: current.refreshToken } : {};
      const res = await axios.post(`${normalizedBase}/api/v1/auth/refresh`, body, {
        withCredentials: true,
        timeout: 15_000,
        headers: {
          'X-Roohae-CSRF': '1',
          'X-Roohae-Scope': scope,
        },
      });
      const next = extractTokensFromRefreshPayload(res.data);
      if (!next) {
        throw new Error('Malformed refresh response');
      }
      const merged: AuthTokens = {
        accessToken: next.accessToken,
        refreshToken: next.refreshToken || current?.refreshToken || '',
      };
      lastSessionRejection = null;
      store.setTokens(merged);
      store.onTokensRefreshed?.(merged);
      return merged;
    } catch (err) {
      if (axios.isAxiosError(err)) {
        const status = err.response?.status;
        // Only clear & trigger session expiry when the server explicitly rejects the refresh session.
        if (status === 401 || status === 403) {
          lastSessionRejection = err;
          store.setTokens(null);
          store.onSessionExpired();
          return null;
        }
      }
      // Transient network disconnect, timeout, or 5xx error: preserve session state and propagate.
      throw err;
    }
  }

  function refreshTokensSingleFlight(): Promise<AuthTokens | null> {
    refreshing ??= executeRefresh().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  client.ensureFreshAccessToken = async () => {
    const tokens = store.getTokens();
    if (!tokens?.accessToken) {
      return refreshTokensSingleFlight();
    }
    const expMs = decodeJwtExpMs(tokens.accessToken);
    if (expMs !== null && expMs - Date.now() <= REFRESH_LEEWAY_MS) {
      return refreshTokensSingleFlight();
    }
    return tokens;
  };

  client.logoutSession = async () => {
    const current = store.getTokens();
    try {
      const body = current?.refreshToken ? { refreshToken: current.refreshToken } : {};
      await axios.post(`${normalizedBase}/api/v1/auth/logout`, body, {
        withCredentials: true,
        timeout: 10_000,
        headers: {
          'X-Roohae-CSRF': '1',
          'X-Roohae-Scope': scope,
        },
      });
    } catch {
      // Even if network is unreachable during sign out, proceed to clear client session.
    }
  };

  client.interceptors.request.use(async (config: InternalAxiosRequestConfig) => {
    config.withCredentials = true;
    config.headers.set('X-Roohae-Scope', scope);
    if (isAuthEndpoint(config.url)) {
      if (config.url?.includes('/auth/refresh') || config.url?.includes('/auth/logout')) {
        config.headers.set('X-Roohae-CSRF', '1');
      }
      return config;
    }

    let tokens = store.getTokens();
    if (tokens?.accessToken) {
      const expMs = decodeJwtExpMs(tokens.accessToken);
      if (expMs !== null && expMs - Date.now() <= REFRESH_LEEWAY_MS) {
        let fresh: AuthTokens | null = null;
        try {
          fresh = await refreshTokensSingleFlight();
        } catch {
          // Transient network/5xx error during proactive refresh: proceed with current token.
          fresh = tokens;
        }
        if (!fresh) {
          throw lastSessionRejection ?? new AxiosError('Session expired', 'ERR_SESSION_EXPIRED', config);
        }
        tokens = fresh;
      }
    }

    if (tokens?.accessToken) {
      config.headers.set('Authorization', `Bearer ${tokens.accessToken}`);
    }
    return config;
  });

  client.interceptors.response.use(
    (res) => res,
    async (error: AxiosError) => {
      const original = error.config as (InternalAxiosRequestConfig & { _retried?: boolean }) | undefined;
      const status = error.response?.status;

      if (
        status === 401 &&
        original &&
        !original._retried &&
        !isAuthEndpoint(original.url)
      ) {
        original._retried = true;
        const tokens = await refreshTokensSingleFlight();
        if (tokens?.accessToken) {
          original.headers.set('Authorization', `Bearer ${tokens.accessToken}`);
          return client(original);
        }
      }
      throw error;
    },
  );

  return client;
}

/** Extract a human-readable message from any API error, distinguishing auth vs network vs server failures. */
export function apiErrorMessage(error: unknown): string {
  if (axios.isAxiosError(error)) {
    if (!error.response || error.code === 'ERR_NETWORK' || error.code === 'ECONNABORTED') {
      return 'Connection lost. Your work is safe locally — check your network and retry.';
    }
    const status = error.response.status;
    const body = error.response.data as ApiFailure | undefined;
    if (body && body.success === false) {
      const details = body.error.details;
      if (Array.isArray(details) && details.length > 0) {
        const first = details[0] as { message?: string };
        if (first?.message) return first.message;
      }
      if (status >= 500) {
        return 'Server temporarily unavailable. Your changes are preserved — please try again.';
      }
      return body.error.message;
    }
    if (status === 403) return 'You do not have permission to perform this action.';
    if (status >= 500) return 'Server temporarily unavailable. Please try again.';
  }
  return error instanceof Error ? error.message : 'Something went wrong';
}

/** Unwrap the standard `{ success, data, meta }` envelope. */
export function unwrap<T>(payload: { data: { success: true; data: T } }): T {
  return payload.data.data;
}

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
const ASSET_PATH_RE = /\/api\/v1\/assets\/([0-9a-fA-F]{24})(?:\/content)?(?:\?([^#]*))?$/i;

/**
 * Normalize an Asset ID or URL to the configured API base URL's GridFS content endpoint
 * (`${apiBaseUrl}/api/v1/assets/${id}/content`), stripping stale localhost origins and
 * query-string auth tokens so image fetches always use authenticated Bearer headers.
 */
export function resolveGridFsAssetUrl(
  apiBaseUrl: string,
  assetIdOrUrl: string,
  variant?: string,
): string {
  const raw = assetIdOrUrl.trim();
  if (!raw) return '';
  if (raw.startsWith('data:') || raw.startsWith('blob:')) return raw;

  const base = apiBaseUrl.replace(/\/+$/, '');

  if (OBJECT_ID_RE.test(raw)) {
    const qs = variant ? `?variant=${encodeURIComponent(variant)}` : '';
    return `${base}/api/v1/assets/${raw}/content${qs}`;
  }

  const assetMatch = raw.match(ASSET_PATH_RE);
  if (assetMatch?.[1]) {
    const id = assetMatch[1];
    let resolvedVariant = variant;
    if (!resolvedVariant && assetMatch[2]) {
      resolvedVariant = new URLSearchParams(assetMatch[2]).get('variant') ?? undefined;
    }
    const qs = resolvedVariant ? `?variant=${encodeURIComponent(resolvedVariant)}` : '';
    return `${base}/api/v1/assets/${id}/content${qs}`;
  }

  if (raw.startsWith('/uploads/')) {
    return `${base}${raw}`;
  }

  try {
    const parsed = new URL(raw);
    if (parsed.pathname.startsWith('/uploads/')) {
      return `${base}${parsed.pathname}`;
    }
  } catch {
    // Non-absolute path (e.g. static public SVG like /assets/borders/...)
  }

  return raw;
}

/**
 * Build an authenticated binary image fetcher backed by the shared Axios client
 * (Bearer auth + single-flight refresh -> Blob) with explicit GridFS error messages.
 */
interface ImageClientCache {
  lru: Map<string, Blob>;
  totalBytes: number;
  inFlight: Map<string, Promise<Blob>>;
}

const IMAGE_CACHE_MAX_ENTRIES = 80;
const IMAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const imageCacheByClient = new WeakMap<AxiosInstance, ImageClientCache>();

function getClientImageCache(client: AxiosInstance): ImageClientCache {
  let entry = imageCacheByClient.get(client);
  if (!entry) {
    entry = { lru: new Map(), totalBytes: 0, inFlight: new Map() };
    imageCacheByClient.set(client, entry);
  }
  return entry;
}

function writeImageCache(cache: ImageClientCache, key: string, blob: Blob): void {
  if (blob.size > 8 * 1024 * 1024) return;
  const existing = cache.lru.get(key);
  if (existing) {
    cache.totalBytes -= existing.size;
    cache.lru.delete(key);
  }
  cache.lru.set(key, blob);
  cache.totalBytes += blob.size;
  while (cache.lru.size > IMAGE_CACHE_MAX_ENTRIES || cache.totalBytes > IMAGE_CACHE_MAX_BYTES) {
    const oldest = cache.lru.entries().next().value as [string, Blob] | undefined;
    if (!oldest) break;
    cache.lru.delete(oldest[0]);
    cache.totalBytes -= oldest[1].size;
  }
}

export function createAuthenticatedImageFetcher(
  client: AxiosInstance,
  apiBaseUrl: string,
): (url: string) => Promise<Blob> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const cache = getClientImageCache(client);

  return async (inputUrl: string): Promise<Blob> => {
    const target = resolveGridFsAssetUrl(base, inputUrl);
    if (!target) {
      throw new Error('Missing image asset reference.');
    }

    if (target.startsWith('data:') || target.startsWith('blob:') || target.startsWith('/assets/')) {
      const res = await fetch(target);
      if (!res.ok) {
        throw new Error(`Could not load local image asset (${res.status}).`);
      }
      const blob = await res.blob();
      if (!blob || blob.size === 0) {
        throw new Error('Image content is empty or invalid.');
      }
      return blob;
    }

    const cached = cache.lru.get(target);
    if (cached) {
      // Refresh LRU recency
      cache.lru.delete(target);
      cache.lru.set(target, cached);
      return cached;
    }

    const pending = cache.inFlight.get(target);
    if (pending) return pending;

    const loadPromise = (async (): Promise<Blob> => {
      const isApiAsset =
        target.startsWith(`${base}/api/v1/`) ||
        target.startsWith(`${base}/uploads/`) ||
        target.startsWith('/api/v1/');

      if (!isApiAsset) {
        const res = await fetch(target, { mode: 'cors', credentials: 'omit' });
        if (!res.ok) {
          throw new Error(`Failed to fetch external image (${res.status}).`);
        }
        const blob = await res.blob();
        if (!blob || blob.size === 0) {
          throw new Error('Image content is empty or invalid.');
        }
        writeImageCache(cache, target, blob);
        return blob;
      }

      try {
        const requestUrl = target.startsWith(`${base}/api/v1/`)
          ? target.slice(`${base}/api/v1`.length)
          : target;
        const response = await client.get<ArrayBuffer>(requestUrl, {
          responseType: 'arraybuffer',
        });
        const contentType =
          String(response.headers?.['content-type'] ?? '').split(';')[0]?.trim() || 'image/png';
        if (!contentType.startsWith('image/') && contentType !== 'application/octet-stream') {
          throw new Error(`Invalid image content type received (${contentType}).`);
        }
        const blob = new Blob([response.data], { type: contentType });
        if (blob.size === 0) {
          throw new Error('GridFS returned empty image data.');
        }
        writeImageCache(cache, target, blob);
        return blob;
      } catch (err) {
        if (axios.isAxiosError(err)) {
          const status = err.response?.status;
          if (status === 401) {
            throw new Error(
              'Authentication expired while loading image. Please sign in again and retry.',
            );
          }
          if (status === 403) {
            throw new Error('You do not have permission to access this private image asset.');
          }
          if (status === 404) {
            throw new Error('Image asset or GridFS binary was not found.');
          }
          if (status === 503) {
            throw new Error('Image storage is temporarily unavailable. Please try again.');
          }
          if (!err.response || err.code === 'ERR_NETWORK' || err.code === 'ECONNABORTED') {
            throw new Error('Network or CORS failure while loading image from GridFS. Please retry.');
          }
        }
        throw err instanceof Error ? err : new Error('Failed to load image from GridFS.');
      }
    })();

    cache.inFlight.set(target, loadPromise);
    try {
      return await loadPromise;
    } finally {
      cache.inFlight.delete(target);
    }
  };
}

/**
 * Adaptive upload deadline (90s base + 12s per MiB, capped at 180s) so multi-megabyte
 * GridFS uploads over slower connections do not hit the 20s JSON API timeout.
 */
export function computeUploadTimeoutMs(sizeBytes?: number): number {
  const mb = Math.max(0, Math.ceil((sizeBytes ?? 0) / (1024 * 1024)));
  return Math.min(180_000, Math.max(90_000, 60_000 + mb * 12_000));
}

export type UploadErrorCategory = 'timeout' | 'network' | 'auth' | 'validation' | 'storage' | 'unknown';

export function classifyUploadError(err: unknown): {
  category: UploadErrorCategory;
  message: string;
} {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const serverMsg =
      (err.response?.data as { error?: { message?: string }; message?: string } | undefined)?.error
        ?.message ?? (err.response?.data as { message?: string } | undefined)?.message;

    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || /timeout/i.test(err.message)) {
      return {
        category: 'timeout',
        message: 'Upload timed out before confirmation. Retry safely — no duplicate file will be created.',
      };
    }
    if (!err.response || err.code === 'ERR_NETWORK') {
      return {
        category: 'network',
        message: 'Network connection interrupted during upload. Check your connection and retry.',
      };
    }
    if (status === 401 || status === 403) {
      return {
        category: 'auth',
        message: serverMsg || 'Session expired while uploading. Sign in and retry.',
      };
    }
    if (status === 400 || status === 413 || status === 422) {
      return {
        category: 'validation',
        message: serverMsg || 'Image file rejected by validation.',
      };
    }
    if (status === 503 || status === 500 || status === 502 || status === 504) {
      return {
        category: 'storage',
        message: serverMsg || 'GridFS image storage is temporarily unavailable. Please retry.',
      };
    }
    return { category: 'unknown', message: serverMsg || err.message || 'Upload failed' };
  }
  if (err instanceof Error) {
    if (/timeout/i.test(err.message)) {
      return {
        category: 'timeout',
        message: 'Upload timed out before confirmation. Retry safely — no duplicate file will be created.',
      };
    }
    return { category: 'unknown', message: err.message };
  }
  return { category: 'unknown', message: 'Upload failed' };
}
