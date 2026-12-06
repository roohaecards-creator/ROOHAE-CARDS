/**
 * FILE PURPOSE:
 * Mongoose schema and model definition for user card design projects.
 *
 * MAIN RESPONSIBILITY:
 * Persists customized user design documents, template origin reference, dimensions,
 * canvas JSON payload (DesignDocument), thumbnail image URL, and edit timestamps.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/projects/projects.service.ts (queries and updates user projects)
 * - packages/shared/src/schemas/project.schema.ts (Zod validation schemas)
 * - apps/user/src/components/ProjectEditor.tsx (User canvas editing UI)
 */

import { Schema, model, type HydratedDocument, type Model } from 'mongoose';
import {
  MEASUREMENT_UNITS,
  type DesignDocument,
  type MeasurementUnit,
} from '@roohae/shared';

export interface ProjectDoc {
  title: string;
  userId: Schema.Types.ObjectId;
  templateId: Schema.Types.ObjectId;
  sourceTemplateId?: Schema.Types.ObjectId;
  sourceTemplateVersionId?: Schema.Types.ObjectId;
  sourceTemplateVersionNumber?: number;
  sourceTemplateRevision?: number;
  isUserCustomized?: boolean;
  isDetachedFromTemplate?: boolean;
  hasUserSavedChanges?: boolean;
  userRevision?: number;
  lastUserModifiedAt?: Date;
  lastTemplateSyncAt?: Date;
  clientRequestId?: string;
  width: number;
  height: number;
  unit: MeasurementUnit;
  document: DesignDocument;
  thumbnailAssetId?: string;
  thumbnailUrl?: string;
  thumbnailRevision?: number;
  lastEditedAt: Date;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
}

export type ProjectDocument = HydratedDocument<ProjectDoc>;

const projectSchema = new Schema<ProjectDoc>(
  {
    title: { type: String, required: true, trim: true, maxlength: 120 },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    templateId: { type: Schema.Types.ObjectId, ref: 'Template', required: true, index: true },
    sourceTemplateId: { type: Schema.Types.ObjectId, ref: 'Template', index: true },
    sourceTemplateVersionId: { type: Schema.Types.ObjectId, ref: 'TemplateVersion', index: true },
    sourceTemplateVersionNumber: { type: Number },
    sourceTemplateRevision: { type: Number },
    isUserCustomized: { type: Boolean },
    isDetachedFromTemplate: { type: Boolean },
    hasUserSavedChanges: { type: Boolean },
    userRevision: { type: Number, default: 0 },
    lastUserModifiedAt: { type: Date },
    lastTemplateSyncAt: { type: Date },
    clientRequestId: { type: String },
    width: { type: Number, required: true },
    height: { type: Number, required: true },
    unit: { type: String, enum: MEASUREMENT_UNITS, required: true },
    document: { type: Schema.Types.Mixed, required: true },
    thumbnailAssetId: { type: String },
    thumbnailUrl: { type: String },
    thumbnailRevision: { type: Number },
    lastEditedAt: { type: Date, default: Date.now },
    revision: { type: Number, default: 0 },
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

projectSchema.index({ userId: 1, lastEditedAt: -1 });
projectSchema.index(
  { userId: 1, clientRequestId: 1 },
  { unique: true, partialFilterExpression: { clientRequestId: { $type: 'string' } } },
);

export const ProjectModel: Model<ProjectDoc> = model<ProjectDoc>('Project', projectSchema);
