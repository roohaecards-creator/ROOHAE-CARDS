/**
 * FILE PURPOSE:
 * Immutable published template version snapshot model.
 *
 * MAIN RESPONSIBILITY:
 * Stores immutable historical snapshots of published templates (DesignDocument,
 * asset IDs, GridFS thumbnail reference, publisher, timestamp, and content hash).
 */

import { Schema, model, type HydratedDocument, type Model } from 'mongoose';
import type { DesignDocument } from '@roohae/shared';

export type TemplateVersionStatus = 'published' | 'superseded' | 'archived';

export interface TemplateVersionDoc {
  templateId: Schema.Types.ObjectId;
  versionNumber: number;
  document: DesignDocument;
  assetIds: string[];
  fontFamilies: string[];
  thumbnailAssetId?: string;
  thumbnailUrl?: string;
  publishedBy: Schema.Types.ObjectId;
  publishedAt: Date;
  documentHash: string;
  status: TemplateVersionStatus;
  sourceDraftRevision: number;
  restoredFromVersionId?: Schema.Types.ObjectId;
  restoredFromVersionNumber?: number;
  idempotencyKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

export type TemplateVersionDocument = HydratedDocument<TemplateVersionDoc>;

const templateVersionSchema = new Schema<TemplateVersionDoc>(
  {
    templateId: { type: Schema.Types.ObjectId, ref: 'Template', required: true, index: true },
    versionNumber: { type: Number, required: true, min: 1 },
    document: { type: Schema.Types.Mixed, required: true },
    assetIds: { type: [String], default: [] },
    fontFamilies: { type: [String], default: [] },
    thumbnailAssetId: { type: String },
    thumbnailUrl: { type: String },
    publishedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    publishedAt: { type: Date, required: true, default: Date.now },
    documentHash: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: ['published', 'superseded', 'archived'],
      default: 'published',
      index: true,
    },
    sourceDraftRevision: { type: Number, required: true, default: 0 },
    restoredFromVersionId: { type: Schema.Types.ObjectId, ref: 'TemplateVersion' },
    restoredFromVersionNumber: { type: Number },
    idempotencyKey: { type: String },
  },
  {
    timestamps: true,
    minimize: false,
    toJSON: {
      versionKey: false,
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = String(ret._id);
        delete ret._id;
        return ret;
      },
    },
  },
);

templateVersionSchema.index({ templateId: 1, versionNumber: 1 }, { unique: true });
templateVersionSchema.index({ templateId: 1, publishedAt: -1 });
templateVersionSchema.index(
  { templateId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);

export const TemplateVersionModel: Model<TemplateVersionDoc> = model<TemplateVersionDoc>(
  'TemplateVersion',
  templateVersionSchema,
);
