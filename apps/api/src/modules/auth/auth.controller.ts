/**
 * FILE PURPOSE:
 * HTTP request controller handling user authentication endpoints and HttpOnly refresh cookies.
 *
 * MAIN RESPONSIBILITY:
 * Dispatches validated requests for registration, login, token refresh, logout,
 * current profile inspection, profile updates, and password changes to AuthService,
 * while setting/clearing Secure HttpOnly refresh cookies scoped by admin vs user persona.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/auth/auth.routes.ts (routes invoke these controller methods)
 * - apps/api/src/modules/auth/auth.service.ts (business logic execution)
 */

import type { CookieOptions, Request, Response } from 'express';
import { env, isProd } from '../../config/env';
import { ApiError } from '../../lib/errors';
import { asyncHandler, created, ok } from '../../lib/http';
import { authService } from './auth.service';

const REFRESH_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function resolveScope(req: Request): 'admin' | 'user' {
  const header = req.headers['x-roohae-scope'];
  if (header === 'admin' || req.body?.scope === 'admin') return 'admin';
  return 'user';
}

function cookieNameFor(scope: 'admin' | 'user'): string {
  return scope === 'admin' ? 'roohae_admin_refresh' : 'roohae_user_refresh';
}

function cookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/api/v1/auth',
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
  };
}

function setRefreshCookie(res: Response, scope: 'admin' | 'user', token: string): void {
  res.cookie(cookieNameFor(scope), token, cookieOptions());
}

function clearRefreshCookie(res: Response, scope: 'admin' | 'user'): void {
  res.clearCookie(cookieNameFor(scope), {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/api/v1/auth',
  });
}

function assertCookieCsrf(req: Request): void {
  const origin = req.headers.origin;
  if (origin && !env.CORS_ORIGINS.includes(origin)) {
    throw ApiError.forbidden('Untrusted request origin');
  }
  const hasCsrfHeader =
    req.headers['x-roohae-csrf'] === '1' || req.headers['x-requested-with'] === 'XMLHttpRequest';
  if (!hasCsrfHeader) {
    throw ApiError.forbidden('Missing CSRF protection header');
  }
}

export const register = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  const result = await authService.register(req.body, scope, req.headers['user-agent']);
  setRefreshCookie(res, scope, result.refreshToken);
  created(res, result);
});

export const login = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  const result = await authService.login(req.body, scope, req.headers['user-agent']);
  setRefreshCookie(res, scope, result.refreshToken);
  ok(res, result);
});

export const refresh = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  const bodyToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined;
  const cookieToken = req.cookies?.[cookieNameFor(scope)] as string | undefined;

  if (!bodyToken && cookieToken) {
    assertCookieCsrf(req);
  }

  const token = cookieToken || bodyToken;
  if (!token) {
    throw ApiError.unauthorized('Refresh token required');
  }

  try {
    const result = await authService.refresh(token, scope, req.headers['user-agent']);
    setRefreshCookie(res, scope, result.refreshToken);
    ok(res, result);
  } catch (err) {
    if (err instanceof ApiError && (err.statusCode === 401 || err.statusCode === 403)) {
      clearRefreshCookie(res, scope);
    }
    throw err;
  }
});

export const logout = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  const bodyToken = typeof req.body?.refreshToken === 'string' ? req.body.refreshToken : undefined;
  const cookieToken = req.cookies?.[cookieNameFor(scope)] as string | undefined;

  if (!bodyToken && cookieToken) {
    assertCookieCsrf(req);
  }

  await authService.logout(cookieToken || bodyToken);
  clearRefreshCookie(res, scope);
  ok(res, { loggedOut: true });
});

export const me = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await authService.me(req.auth!.userId));
});

export const updateProfile = asyncHandler(async (req: Request, res: Response) => {
  ok(res, await authService.updateProfile(req.auth!.userId, req.body));
});

export const changePassword = asyncHandler(async (req: Request, res: Response) => {
  const scope = resolveScope(req);
  const result = await authService.changePassword(req.auth!.userId, req.body, scope);
  setRefreshCookie(res, scope, result.refreshToken);
  ok(res, result);
});
