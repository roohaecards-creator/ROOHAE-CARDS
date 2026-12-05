/**
 * FILE PURPOSE:
 * Contract and interface definitions for MongoDB GridFS binary storage.
 *
 * MAIN RESPONSIBILITY:
 * Defines metadata schemas, streaming upload inputs, stored object records,
 * and the StorageProvider contract implemented by MongoGridFSStorageProvider.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/storage/gridfs.storage.ts
 * - apps/api/src/storage/index.ts
 */

import type { Readable } from 'node:stream';

export type GridFsScope = 'library' | 'user' | 'system' | 'font';
export type GridFsVariant = 'original' | 'thumbnail' | 'font';

export interface GridFsMetadata {
  assetId?: string;
  ownerId: string;
  scope: GridFsScope;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  width?: number;
  height?: number;
  variant: GridFsVariant | string;
  sha256: string;
  createdAt: Date;
  projectId?: string;
  templateId?: string;
  /** Legacy key (e.g. assets/originals/<hash>.png) preserved for backward compatibility. */
  storageKey?: string;
}

export interface PutObjectInput {
  filename: string;
  body: Buffer;
  contentType: string;
  metadata: Omit<GridFsMetadata, 'sizeBytes' | 'sha256' | 'createdAt'> & {
    createdAt?: Date;
    expectedSha256?: string;
  };
}

export interface PutStreamInput {
  filename: string;
  stream: Readable;
  contentType: string;
  metadata: Omit<GridFsMetadata, 'sizeBytes' | 'sha256' | 'createdAt'> & {
    createdAt?: Date;
    expectedSha256?: string;
  };
}

export interface StoredObjectInfo {
  fileId: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  uploadDate: Date;
  metadata: GridFsMetadata;
}

export interface StorageProvider {
  readonly name: 'gridfs';
  readonly bucketName: string;

  ensureIndexes(): Promise<void>;
  put(input: PutObjectInput): Promise<StoredObjectInfo>;
  putStream(input: PutStreamInput): Promise<StoredObjectInfo>;
  openDownloadStream(fileId: string): Readable;
  findFileById(fileId: string): Promise<StoredObjectInfo | null>;
  findFileByKey(storageKey: string): Promise<StoredObjectInfo | null>;
  findFileByChecksum(
    sha256: string,
    ownerId: string,
    variant: string,
  ): Promise<StoredObjectInfo | null>;
  updateMetadata(fileId: string, patch: Partial<GridFsMetadata>): Promise<void>;
  verifyChecksum(fileId: string): Promise<{ valid: boolean; sha256: string; expected?: string }>;
  deleteById(fileId: string): Promise<void>;
  deleteByKey(storageKey: string): Promise<void>;
  publicAssetUrl(assetId: string, options?: { variant?: string; token?: string }): string;
  publicFontUrl(fontId: string, faceIndex: number): string;
}
