/**
 * FILE PURPOSE:
 * Mongoose schema and model for server-side refresh token session tracking and rotation.
 *
 * MAIN RESPONSIBILITY:
 * Persists SHA-256 hashes of issued refresh tokens grouped by session familyId,
 * supporting rotation, reuse detection, explicit logout revocation, and TTL expiry cleanup.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/auth/auth.service.ts (issues, rotates, and revokes sessions)
 */

import { Schema, model, type HydratedDocument, type Model } from 'mongoose';

export interface RefreshSessionDoc {
  userId: Schema.Types.ObjectId;
  tokenHash: string;
  familyId: string;
  scope: 'admin' | 'user';
  expiresAt: Date;
  revokedAt?: Date;
  replacedByHash?: string;
  userAgent?: string;
  createdAt: Date;
  updatedAt: Date;
}

export type RefreshSessionDocument = HydratedDocument<RefreshSessionDoc>;

const refreshSessionSchema = new Schema<RefreshSessionDoc>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    familyId: { type: String, required: true, index: true },
    scope: { type: String, enum: ['admin', 'user'], default: 'user' },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date },
    replacedByHash: { type: String },
    userAgent: { type: String },
  },
  { timestamps: true },
);

// Automatically purge expired refresh sessions from MongoDB.
refreshSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshSessionModel: Model<RefreshSessionDoc> = model<RefreshSessionDoc>(
  'RefreshSession',
  refreshSessionSchema,
);
