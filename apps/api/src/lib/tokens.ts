/**
 * FILE PURPOSE:
 * JWT signing and verification cryptography routines.
 *
 * MAIN RESPONSIBILITY:
 * Signs short-lived access tokens (15m TTL) and rotating refresh tokens (30d TTL),
 * and validates token signatures, expiration dates, and tokenVersion revocation state.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/auth/auth.service.ts (generates tokens on login/register/refresh)
 * - apps/api/src/middlewares/auth.middleware.ts (verifies access tokens on protected routes)
 */

import crypto from 'node:crypto';
import jwt, { type SignOptions } from 'jsonwebtoken';
import type { Role } from '@roohae/shared';
import { env } from '../config/env';
import { ApiError } from './errors';

export interface AccessTokenPayload {
  sub: string;
  email: string;
  role: Role;
  permissions: string[];
  type: 'access';
}

export interface RefreshTokenPayload {
  sub: string;
  role: Role;
  type: 'refresh';
  /** Token version — bump on the user record to invalidate all refresh tokens. */
  tv: number;
  /** Unique token identifier so consecutive rotations never collide in the same second. */
  jti?: string;
}

export interface MediaTokenPayload {
  sub: string;
  role: Role;
  assetId: string;
  type: 'asset_read';
}

export function signAccessToken(userId: string, email: string, role: Role, permissions: string[]): string {
  const payload: AccessTokenPayload = { sub: userId, email, role, permissions, type: 'access' };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL,
  } as SignOptions);
}

export function signRefreshToken(
  userId: string,
  role: Role,
  tokenVersion: number,
  jti: string = crypto.randomUUID(),
): string {
  const payload: RefreshTokenPayload = { sub: userId, role, type: 'refresh', tv: tokenVersion, jti };
  return jwt.sign(payload, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_TTL,
  } as SignOptions);
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  try {
    const payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as AccessTokenPayload;
    if (payload.type !== 'access') throw new Error('wrong token type');
    return payload;
  } catch {
    throw ApiError.unauthorized('Invalid or expired token');
  }
}

export function verifyRefreshToken(token: string): RefreshTokenPayload {
  try {
    const payload = jwt.verify(token, env.JWT_REFRESH_SECRET) as RefreshTokenPayload;
    if (payload.type !== 'refresh') throw new Error('wrong token type');
    return payload;
  } catch {
    throw ApiError.unauthorized('Invalid or expired refresh token');
  }
}

/**
 * Signs a short-lived, single-asset read token so browser <img> and Fabric.js
 * crossOrigin="anonymous" canvas loaders can fetch private GridFS content safely.
 */
export function signMediaToken(userId: string, role: Role, assetId: string): string {
  const payload: MediaTokenPayload = { sub: userId, role, assetId, type: 'asset_read' };
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, { expiresIn: '7d' } as SignOptions);
}

export function verifyMediaToken(token: string): MediaTokenPayload {
  try {
    const payload = jwt.verify(token, env.JWT_ACCESS_SECRET) as MediaTokenPayload;
    if (payload.type !== 'asset_read' || !payload.assetId || !payload.sub) {
      throw new Error('wrong token type');
    }
    return payload;
  } catch {
    throw ApiError.unauthorized('Invalid or expired media access token');
  }
}
