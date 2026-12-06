/**
 * FILE PURPOSE:
 * Authentication business logic, credential hashing, refresh session rotation, and revocation.
 *
 * MAIN RESPONSIBILITY:
 * Handles bcrypt password hashing/verification, user registration, login credential checks,
 * JWT access/refresh token signing, per-session SHA-256 refresh token persistence and rotation,
 * reuse detection, logout family revocation, tokenVersion bumps, and profile updates.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/auth/auth.controller.ts (calls AuthService methods)
 * - apps/api/src/modules/auth/session.model.ts (persists hashed refresh sessions)
 * - apps/api/src/modules/users/user.repository.ts (reads and writes User documents in MongoDB)
 * - apps/api/src/lib/tokens.ts (signs and verifies JWT tokens)
 */

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type {
  ChangePasswordInput,
  LoginInput,
  RegisterInput,
  UpdateProfileInput,
} from '@roohae/shared';
import { ApiError } from '../../lib/errors';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../../lib/tokens';
import { userRepository } from '../users/user.repository';
import type { UserDocument } from '../users/user.model';
import { activityService } from '../activity/activity.service';
import { RefreshSessionModel } from './session.model';

const BCRYPT_ROUNDS = 12;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function issueTokens(user: UserDocument) {
  return {
    accessToken: signAccessToken(user.id, user.email, user.role, user.permissions),
    refreshToken: signRefreshToken(user.id, user.role, user.tokenVersion ?? 0),
  };
}

export class AuthService {
  private async createSession(
    user: UserDocument,
    refreshToken: string,
    scope: 'admin' | 'user',
    familyId: string = crypto.randomUUID(),
    userAgent?: string,
  ): Promise<string> {
    const tokenHash = hashToken(refreshToken);
    await RefreshSessionModel.create({
      userId: user._id,
      tokenHash,
      familyId,
      scope,
      expiresAt: new Date(Date.now() + REFRESH_TTL_MS),
      userAgent,
    });
    return tokenHash;
  }

  async register(input: RegisterInput, scope: 'admin' | 'user' = 'user', userAgent?: string) {
    const existing = await userRepository.findByEmail(input.email);
    if (existing) throw ApiError.conflict('An account with this email already exists');

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    const user = await userRepository.create({
      name: input.name,
      email: input.email,
      passwordHash,
      role: 'user',
    });

    await activityService.log(user.id, 'user', 'auth.register', 'user', user.id);
    const tokens = issueTokens(user);
    await this.createSession(user, tokens.refreshToken, scope, crypto.randomUUID(), userAgent);
    return { user: user.toJSON(), accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  }

  async login(input: LoginInput, scope: 'admin' | 'user' = 'user', userAgent?: string) {
    const user = await userRepository.findByEmail(input.email, true);
    if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) {
      throw ApiError.unauthorized('Invalid email or password');
    }
    if (!user.isActive) throw ApiError.forbidden('This account has been deactivated');

    user.lastLoginAt = new Date();
    const tokens = issueTokens(user);
    await Promise.all([
      user.save(),
      this.createSession(user, tokens.refreshToken, scope, crypto.randomUUID(), userAgent),
    ]);
    void activityService.log(user.id, user.role, 'auth.login', 'user', user.id);
    return { user: user.toJSON(), accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  }

  async refresh(refreshToken: string, scope: 'admin' | 'user' = 'user', userAgent?: string) {
    const payload = verifyRefreshToken(refreshToken);
    const user = await userRepository.findByIdWithSecrets(payload.sub);
    if (!user || !user.isActive) throw ApiError.unauthorized('Account unavailable');
    if ((user.tokenVersion ?? 0) !== payload.tv) {
      throw ApiError.unauthorized('Session has been revoked');
    }

    const tokenHash = hashToken(refreshToken);
    const session = await RefreshSessionModel.findOne({ tokenHash }).exec();
    if (!session) {
      throw ApiError.unauthorized('Refresh session not found or expired');
    }
    if (session.revokedAt || session.expiresAt.getTime() <= Date.now()) {
      // Reuse of a rotated/logged-out token revokes the entire session family.
      await RefreshSessionModel.updateMany(
        { familyId: session.familyId, revokedAt: { $exists: false } },
        { $set: { revokedAt: new Date() } },
      ).exec();
      throw ApiError.unauthorized('Session has expired or been revoked');
    }

    const tokens = issueTokens(user);
    const newHash = hashToken(tokens.refreshToken);
    await Promise.all([
      this.createSession(
        user,
        tokens.refreshToken,
        session.scope ?? scope,
        session.familyId,
        userAgent,
      ),
      RefreshSessionModel.updateOne(
        { _id: session._id },
        { $set: { revokedAt: new Date(), replacedByHash: newHash } },
      ).exec(),
    ]);

    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  }

  async logout(refreshToken?: string): Promise<void> {
    if (!refreshToken) return;
    const tokenHash = hashToken(refreshToken);
    const session = await RefreshSessionModel.findOne({ tokenHash }).exec();
    if (!session) return;
    await RefreshSessionModel.updateMany(
      { familyId: session.familyId, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date() } },
    ).exec();
  }

  async me(userId: string) {
    const user = await userRepository.findById(userId);
    if (!user) throw ApiError.notFound('User');
    return user.toJSON();
  }

  async updateProfile(userId: string, input: UpdateProfileInput) {
    const user = await userRepository.findById(userId);
    if (!user) throw ApiError.notFound('User');
    if (input.name !== undefined) user.name = input.name;
    if (input.avatarUrl !== undefined) user.avatarUrl = input.avatarUrl || undefined;
    await user.save();
    return user.toJSON();
  }

  async changePassword(userId: string, input: ChangePasswordInput, scope: 'admin' | 'user' = 'user') {
    const user = await userRepository.findByIdWithSecrets(userId);
    if (!user) throw ApiError.notFound('User');
    if (!(await bcrypt.compare(input.currentPassword, user.passwordHash))) {
      throw ApiError.badRequest('Current password is incorrect');
    }
    user.passwordHash = await bcrypt.hash(input.newPassword, BCRYPT_ROUNDS);
    user.tokenVersion = (user.tokenVersion ?? 0) + 1; // revoke existing sessions
    await user.save();
    await RefreshSessionModel.updateMany(
      { userId: user._id, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date() } },
    ).exec();

    const tokens = issueTokens(user);
    await this.createSession(user, tokens.refreshToken, scope);
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  }
}

export const authService = new AuthService();
