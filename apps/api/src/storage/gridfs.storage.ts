/**
 * FILE PURPOSE:
 * Production MongoDB GridFS binary storage provider.
 *
 * MAIN RESPONSIBILITY:
 * Streams image, thumbnail, signature, background-removed, and font binaries directly
 * into MongoDB Atlas GridFS (roohaeImages.files / roohaeImages.chunks) using the existing
 * Mongoose database connection, computing and verifying SHA-256 checksums without buffering
 * large files unnecessarily in RAM.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/config/database.ts (uses active Mongoose MongoDB connection)
 * - apps/api/src/storage/index.ts (exposes singleton instance)
 * - apps/api/src/modules/assets/* & apps/api/src/modules/fonts/*
 */

import crypto from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import mongoose, { mongo } from 'mongoose';
import { env } from '../config/env';
import { ApiError } from '../lib/errors';
import { logger } from '../lib/logger';
import type {
  GridFsMetadata,
  PutObjectInput,
  PutStreamInput,
  StorageProvider,
  StoredObjectInfo,
} from './storage.provider';

export const GRIDFS_BUCKET_NAME = 'roohaeImages';
/** 1 MiB GridFS chunks (reduces WAN round-trips to MongoDB Atlas while staying well under 16 MiB doc cap). */
export const GRIDFS_CHUNK_SIZE_BYTES = 1024 * 1024;

type RawGridFsDoc = {
  _id: mongo.ObjectId;
  length: number;
  chunkSize: number;
  uploadDate: Date;
  filename: string;
  metadata?: GridFsMetadata & { contentType?: string };
};

export class MongoGridFSStorageProvider implements StorageProvider {
  readonly name = 'gridfs' as const;
  readonly bucketName = GRIDFS_BUCKET_NAME;
  private indexesPromise: Promise<void> | null = null;

  private getDb(): mongo.Db {
    const conn = mongoose.connection;
    if (conn.readyState !== 1 || !conn.db) {
      throw ApiError.serviceUnavailable(
        'MongoDB GridFS storage is unavailable — database not connected',
        'STORAGE_UNAVAILABLE',
      );
    }
    return conn.db;
  }

  getBucket(): mongo.GridFSBucket {
    return new mongo.GridFSBucket(this.getDb(), {
      bucketName: this.bucketName,
      chunkSizeBytes: GRIDFS_CHUNK_SIZE_BYTES,
    });
  }

  private filesCollection() {
    return this.getDb().collection<RawGridFsDoc>(`${this.bucketName}.files`);
  }

  async ensureIndexes(): Promise<void> {
    if (this.indexesPromise) return this.indexesPromise;
    this.indexesPromise = (async () => {
      const col = this.filesCollection();
      await Promise.all([
        col.createIndex({ 'metadata.assetId': 1, 'metadata.variant': 1 }),
        col.createIndex({ 'metadata.sha256': 1, 'metadata.ownerId': 1, 'metadata.variant': 1 }),
        col.createIndex({ 'metadata.storageKey': 1 }),
        col.createIndex({ 'metadata.ownerId': 1, uploadDate: -1 }),
        col.createIndex({ 'metadata.scope': 1, uploadDate: -1 }),
      ]);
    })().catch((err) => {
      this.indexesPromise = null;
      logger.warn({ err }, 'Failed to ensure GridFS metadata indexes');
    });
    return this.indexesPromise;
  }

  private toStoredInfo(doc: RawGridFsDoc): StoredObjectInfo {
    const meta = doc.metadata ?? ({} as GridFsMetadata);
    return {
      fileId: doc._id.toHexString(),
      filename: doc.filename,
      sizeBytes: doc.length ?? meta.sizeBytes ?? 0,
      sha256: meta.sha256 ?? '',
      contentType: meta.mimeType ?? 'application/octet-stream',
      uploadDate: doc.uploadDate ?? meta.createdAt ?? new Date(),
      metadata: meta,
    };
  }

  private toObjectId(fileId: string): mongo.ObjectId {
    if (!mongo.ObjectId.isValid(fileId)) {
      throw ApiError.badRequest('Invalid storage file identifier');
    }
    return new mongo.ObjectId(fileId);
  }

  async put(input: PutObjectInput): Promise<StoredObjectInfo> {
    return this.putStream({
      filename: input.filename,
      stream: Readable.from(input.body),
      contentType: input.contentType,
      metadata: input.metadata,
    });
  }

  async putStream(input: PutStreamInput): Promise<StoredObjectInfo> {
    // Capture any synchronous/early stream error before awaiting index initialization.
    let earlyError: unknown = null;
    const onEarlyError = (err: unknown) => {
      earlyError = err;
    };
    input.stream.once('error', onEarlyError);
    try {
      await this.ensureIndexes();
    } finally {
      input.stream.off('error', onEarlyError);
    }
    if (earlyError) throw earlyError;

    const bucket = this.getBucket();
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;
    const createdAt = input.metadata.createdAt ?? new Date();

    const { expectedSha256, ...restMeta } = input.metadata;
    const initialMeta: GridFsMetadata = {
      ...restMeta,
      mimeType: input.contentType,
      sizeBytes: 0,
      sha256: '',
      createdAt,
    };

    const uploadStream = bucket.openUploadStream(input.filename, {
      chunkSizeBytes: GRIDFS_CHUNK_SIZE_BYTES,
      metadata: initialMeta,
    });

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });

    try {
      await pipeline(input.stream, meter, uploadStream);
    } catch (err) {
      // Clean up any partial chunks/file document left by an aborted or failed stream.
      try {
        await uploadStream.abort();
      } catch {
        /* ignore abort cleanup error */
      }
      try {
        await bucket.delete(uploadStream.id);
      } catch {
        /* ignore delete cleanup error */
      }
      if (err instanceof ApiError) throw err;
      logger.error({ err }, 'GridFS streaming upload failed');
      throw ApiError.serviceUnavailable(
        'Failed to write file to MongoDB GridFS storage',
        'STORAGE_WRITE_FAILED',
      );
    }

    const sha256 = hash.digest('hex');
    if (expectedSha256 && expectedSha256 !== sha256) {
      await this.deleteById(uploadStream.id.toHexString()).catch(() => undefined);
      throw ApiError.badRequest('File integrity check failed (SHA-256 mismatch)');
    }

    // Persist computed sizeBytes and sha256 on the files metadata document.
    await this.filesCollection().updateOne(
      { _id: uploadStream.id },
      { $set: { 'metadata.sizeBytes': sizeBytes, 'metadata.sha256': sha256 } },
    );

    return {
      fileId: uploadStream.id.toHexString(),
      filename: input.filename,
      sizeBytes,
      sha256,
      contentType: input.contentType,
      uploadDate: createdAt,
      metadata: {
        ...initialMeta,
        sizeBytes,
        sha256,
      },
    };
  }

  openDownloadStream(fileId: string): Readable {
    const bucket = this.getBucket();
    const id = this.toObjectId(fileId);
    return bucket.openDownloadStream(id);
  }

  async findFileById(fileId: string): Promise<StoredObjectInfo | null> {
    if (!mongo.ObjectId.isValid(fileId)) return null;
    const doc = await this.filesCollection().findOne({ _id: new mongo.ObjectId(fileId) });
    return doc ? this.toStoredInfo(doc) : null;
  }

  async findFileByKey(storageKey: string): Promise<StoredObjectInfo | null> {
    const doc = await this.filesCollection().findOne({ 'metadata.storageKey': storageKey });
    return doc ? this.toStoredInfo(doc) : null;
  }

  async findFileByChecksum(
    sha256: string,
    ownerId: string,
    variant: string,
  ): Promise<StoredObjectInfo | null> {
    const doc = await this.filesCollection().findOne({
      'metadata.sha256': sha256,
      'metadata.ownerId': ownerId,
      'metadata.variant': variant,
    });
    return doc ? this.toStoredInfo(doc) : null;
  }

  async updateMetadata(fileId: string, patch: Partial<GridFsMetadata>): Promise<void> {
    const id = this.toObjectId(fileId);
    const setFields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) setFields[`metadata.${key}`] = value;
    }
    if (Object.keys(setFields).length === 0) return;
    await this.filesCollection().updateOne({ _id: id }, { $set: setFields });
  }

  async verifyChecksum(
    fileId: string,
  ): Promise<{ valid: boolean; sha256: string; expected?: string }> {
    const info = await this.findFileById(fileId);
    if (!info) throw ApiError.notFound('Stored file');

    const stream = this.openDownloadStream(fileId);
    const hash = crypto.createHash('sha256');
    for await (const chunk of stream) {
      hash.update(chunk as Buffer);
    }
    const sha256 = hash.digest('hex');
    const expected = info.sha256 || undefined;
    return {
      valid: expected ? sha256 === expected : true,
      sha256,
      expected,
    };
  }

  async deleteById(fileId: string): Promise<void> {
    if (!mongo.ObjectId.isValid(fileId)) return;
    const bucket = this.getBucket();
    try {
      await bucket.delete(new mongo.ObjectId(fileId));
    } catch (err) {
      const message = (err as Error)?.message ?? '';
      if (!message.includes('File not found')) {
        throw err;
      }
    }
  }

  async deleteByKey(storageKey: string): Promise<void> {
    const file = await this.findFileByKey(storageKey);
    if (file) await this.deleteById(file.fileId);
  }

  publicAssetUrl(assetId: string, options: { variant?: string; token?: string } = {}): string {
    const base = env.API_BASE_URL.replace(/\/$/, '');
    const params = new URLSearchParams();
    if (options.variant) params.set('variant', options.variant);
    if (options.token) params.set('token', options.token);
    const qs = params.toString();
    return `${base}/api/v1/assets/${assetId}/content${qs ? `?${qs}` : ''}`;
  }

  publicFontUrl(fontId: string, faceIndex: number): string {
    const base = env.API_BASE_URL.replace(/\/$/, '');
    return `${base}/api/v1/fonts/${fontId}/faces/${faceIndex}/content`;
  }
}
