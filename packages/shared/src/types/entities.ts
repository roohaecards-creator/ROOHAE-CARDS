/**
 * FILE PURPOSE:
 * Core entity model definitions for all domain resources in the Roohae platform.
 *
 * MAIN RESPONSIBILITY:
 * Defines TypeScript interfaces for User, Category, Asset, Font, Template,
 * Project, and ActivityLog entities stored in MongoDB and exchanged via APIs.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/* (Mongoose document interfaces)
 * - packages/shared/src/types/api.ts (API payloads)
 * - apps/admin & apps/user (UI types and queries)
 */

import type {
  AssetKind,
  MeasurementUnit,
  Orientation,
  Role,
  TemplateStatus,
} from '../constants';
import type { DesignDocument } from './design';

/** All persisted entities share these fields. */
export interface BaseEntity {
  id: string;
  createdAt: string;
  updatedAt: string;
}

export interface User extends BaseEntity {
  name: string;
  email: string;
  role: Role;
  avatarUrl?: string;
  isActive: boolean;
  lastLoginAt?: string;
}

export interface Category extends BaseEntity {
  name: string;
  slug: string;
  width: number;
  height: number;
  unit: MeasurementUnit;
  orientation: Orientation;
  description?: string;
  thumbnailAssetId?: string;
  isActive: boolean;
  templateCount?: number;
}

export interface AssetVariant {
  /** e.g. "thumbnail", "preview" */
  name: string;
  key: string;
  url: string;
  width?: number;
  height?: number;
  sizeBytes: number;
}

export interface Asset extends BaseEntity {
  kind: AssetKind;
  originalName: string;
  mimeType: string;
  /** Storage key of the ORIGINAL, untouched file. */
  key: string;
  url: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  durationMs?: number;
  /** Derived, optimized renditions. The original is never modified. */
  variants: AssetVariant[];
  tags: string[];
  folder?: string;
  uploadedBy: string;
}

export interface FontFace {
  weight: number;
  style: 'normal' | 'italic';
  key: string;
  url: string;
  format: 'opentype' | 'truetype' | 'woff' | 'woff2';
  sizeBytes: number;
}

export interface Font extends BaseEntity {
  family: string;
  category?: 'serif' | 'sans-serif' | 'display' | 'handwriting' | 'monospace';
  faces: FontFace[];
  isActive: boolean;
  uploadedBy: string;
}

export interface TemplateVersion extends BaseEntity {
  templateId: string;
  versionNumber: number;
  document: DesignDocument;
  assetIds: string[];
  fontFamilies: string[];
  thumbnailAssetId?: string;
  thumbnailUrl?: string;
  publishedBy: string;
  publishedByUser?: { id: string; name: string; email: string };
  publishedAt: string;
  documentHash: string;
  status: 'published' | 'superseded' | 'archived';
  sourceDraftRevision: number;
  restoredFromVersionId?: string;
  restoredFromVersionNumber?: number;
}

export interface Template extends BaseEntity {
  title: string;
  slug: string;
  categoryId: string;
  category?: Category;
  status: TemplateStatus;
  width: number;
  height: number;
  unit: MeasurementUnit;
  orientation: Orientation;
  document: DesignDocument;
  draftDocument?: DesignDocument;
  draftRevision?: number;
  publishedVersionId?: string;
  publishedVersionNumber?: number;
  publishedRevision?: number;
  hasUnpublishedChanges?: boolean;
  lastPublishedBy?: string;
  thumbnailAssetId?: string;
  thumbnailUrl?: string;
  /** Revision of the saved document that the current thumbnail represents. */
  thumbnailRevision?: number;
  /** Asset ids referenced by the document — used for integrity checks and prefetching. */
  assetIds: string[];
  fontFamilies: string[];
  tags: string[];
  createdBy: string;
  publishedAt?: string;
  usageCount: number;
  /** Optimistic concurrency revision incremented on every persisted save. */
  revision: number;
}

export interface Project extends BaseEntity {
  title: string;
  userId: string;
  templateId: string;
  sourceTemplateId?: string;
  sourceTemplateVersionId?: string;
  sourceTemplateVersionNumber?: number;
  sourceTemplateRevision?: number;
  isUserCustomized?: boolean;
  isDetachedFromTemplate?: boolean;
  hasUserSavedChanges?: boolean;
  userRevision?: number;
  lastUserModifiedAt?: string;
  lastTemplateSyncAt?: string;
  hasNewerTemplateVersion?: boolean;
  latestPublishedVersionNumber?: number;
  canAutoSync?: boolean;
  template?: Pick<Template, 'id' | 'title' | 'thumbnailUrl'>;
  width: number;
  height: number;
  unit: MeasurementUnit;
  document: DesignDocument;
  thumbnailAssetId?: string;
  thumbnailUrl?: string;
  /** Revision of the saved document that the current thumbnail represents. */
  thumbnailRevision?: number;
  lastEditedAt: string;
  /** Optimistic concurrency revision incremented on every persisted save. */
  revision: number;
}

export interface ActivityLog extends BaseEntity {
  actorId: string;
  actorRole: Role;
  action: string;
  entityType: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
}
