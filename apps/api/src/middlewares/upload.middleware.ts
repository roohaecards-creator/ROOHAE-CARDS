/**
 * FILE PURPOSE:
 * Streaming multipart/form-data upload validation and MongoDB GridFS ingestion middleware.
 *
 * MAIN RESPONSIBILITY:
 * Uses a custom Multer StorageEngine backed by MongoGridFSStorageProvider to stream uploaded
 * binary files directly into MongoDB GridFS (roohaeImages) without buffering large files in RAM.
 * Validates MIME types, magic-byte file headers, file size quotas, and SVG safety.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/storage/index.ts (MongoGridFSStorageProvider)
 * - apps/api/src/lib/media-security.ts (magic-byte checks & SVG sanitization)
 * - apps/api/src/modules/assets/assets.routes.ts
 * - apps/api/src/modules/fonts/fonts.routes.ts
 */

import path from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import type { Request } from 'express';
import multer, { MulterError, type StorageEngine } from 'multer';
import sharp from 'sharp';
import {
  ALLOWED_ASSET_MIME_TYPES,
  FONT_EXTENSIONS,
  MAX_ASSET_SIZE_BYTES,
  MAX_FONT_SIZE_BYTES,
  REPLACEMENT_MAX_MB,
  REPLACEMENT_MIME_TYPES,
} from '@roohae/shared';
import { ApiError } from '../lib/errors';
import { isValidFontMagic, isValidImageMagic, sanitizeSvg } from '../lib/media-security';
import { getStorage } from '../storage';
import type { GridFsScope, GridFsVariant } from '../storage/storage.provider';

const MAX_SVG_BYTES = 5 * 1024 * 1024; // 5 MiB cap for vector XML sanitization

const FONT_MIME_BY_EXT: Record<string, string> = {
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export interface PrecomputedThumb {
  buffer: Buffer;
  width?: number;
  height?: number;
  origWidth?: number;
  origHeight?: number;
}

export interface StreamedGridFsFile extends Express.Multer.File {
  gridFsFileId: string;
  sha256: string;
  sizeBytes: number;
  precomputedThumb?: PrecomputedThumb;
}

interface GridFsEngineOptions {
  kind: 'image' | 'font';
  resolveScope: (req: Request) => GridFsScope;
  variant: GridFsVariant;
}

/**
 * Streams incoming Multer file streams straight into MongoDB GridFS while inspecting
 * the opening bytes for magic-number validity and aborting/cleaning up on errors.
 */
class GridFsMulterStorage implements StorageEngine {
  constructor(private readonly opts: GridFsEngineOptions) {}

  _handleFile(
    req: Request,
    file: Express.Multer.File,
    cb: (error?: unknown, info?: Partial<StreamedGridFsFile>) => void,
  ): void {
    const ownerId = req.auth?.userId ?? 'anonymous';
    const scope = this.opts.resolveScope(req);
    const storage = getStorage();

    // SVG files require XML sanitization before writing to GridFS.
    if (this.opts.kind === 'image' && file.mimetype === 'image/svg+xml') {
      const chunks: Buffer[] = [];
      let total = 0;
      let aborted = false;

      file.stream.on('limit', () => {
        aborted = true;
      });
      file.stream.on('data', (chunk: Buffer) => {
        if (aborted) return;
        total += chunk.length;
        if (total > MAX_SVG_BYTES) {
          aborted = true;
          cb(ApiError.tooLarge('SVG file exceeds 5 MB limit'));
          return;
        }
        chunks.push(chunk);
      });
      file.stream.on('error', (err) => {
        if (!aborted) cb(err);
      });
      file.stream.on('end', () => {
        if (aborted) {
          if ((file.stream as { truncated?: boolean }).truncated) {
            cb(new MulterError('LIMIT_FILE_SIZE', file.fieldname));
          }
          return;
        }
        void (async () => {
          try {
            const rawBuf = Buffer.concat(chunks);
            if (!isValidImageMagic(rawBuf.subarray(0, 512), 'image/svg+xml')) {
              throw ApiError.badRequest('Invalid SVG file header');
            }
            const cleanSvg = sanitizeSvg(rawBuf.toString('utf8'));
            const cleanBuf = Buffer.from(cleanSvg, 'utf8');
            const stored = await storage.put({
              filename: file.originalname,
              body: cleanBuf,
              contentType: 'image/svg+xml',
              metadata: {
                ownerId,
                scope,
                originalName: file.originalname,
                mimeType: 'image/svg+xml',
                variant: this.opts.variant,
              },
            });
            cb(null, {
              gridFsFileId: stored.fileId,
              sha256: stored.sha256,
              sizeBytes: stored.sizeBytes,
              size: stored.sizeBytes,
            });
          } catch (err) {
            cb(err);
          }
        })();
      });
      return;
    }

    // Binary raster images and fonts: stream straight to GridFS without RAM buffering.
    const ext = path.extname(file.originalname).toLowerCase();
    const contentType =
      this.opts.kind === 'font'
        ? FONT_MIME_BY_EXT[ext] ?? file.mimetype
        : file.mimetype;

    let truncated = false;
    file.stream.on('limit', () => {
      truncated = true;
    });

    const headerChunks: Buffer[] = [];
    let headerLen = 0;
    let headerVerified = false;
    const pass = new PassThrough();
    const isRasterImage =
      this.opts.kind === 'image' && contentType.startsWith('image/') && contentType !== 'image/svg+xml';

    // Tee raster images into a streaming Sharp thumbnailer in parallel with GridFS
    // so we never have to re-download multi-MB originals from MongoDB Atlas afterwards.
    let thumbPromise: Promise<PrecomputedThumb | undefined> = Promise.resolve(undefined);
    let thumbStream: PassThrough | null = null;
    let sharpThumb: ReturnType<typeof sharp> | null = null;
    let sharpMeta: ReturnType<typeof sharp> | null = null;
    if (isRasterImage) {
      thumbStream = new PassThrough();
      thumbStream.on('error', () => undefined);
      sharpThumb = sharp({ failOn: 'none', limitInputPixels: false })
        .rotate()
        .resize(480, 480, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 });
      sharpMeta = sharp({ failOn: 'none', limitInputPixels: false });
      sharpThumb.on('error', () => undefined);
      sharpMeta.on('error', () => undefined);
      thumbStream.pipe(sharpThumb);
      thumbStream.pipe(sharpMeta);
      thumbPromise = Promise.all([
        sharpThumb.toBuffer({ resolveWithObject: true }).catch(() => undefined),
        sharpMeta.metadata().catch(() => undefined),
      ]).then(([webp, meta]) =>
        webp
          ? {
              buffer: webp.data,
              width: webp.info.width,
              height: webp.info.height,
              origWidth: meta?.width,
              origHeight: meta?.height,
            }
          : undefined,
      );
    }

    const headerInspector = new Transform({
      transform: (chunk: Buffer, _encoding, done) => {
        if (!headerVerified) {
          headerChunks.push(chunk);
          headerLen += chunk.length;
          if (headerLen >= 16) {
            const head = Buffer.concat(headerChunks).subarray(0, 512);
            const ok =
              this.opts.kind === 'font'
                ? isValidFontMagic(head, ext)
                : isValidImageMagic(head, contentType);
            if (!ok) {
              done(
                ApiError.badRequest(
                  `File content does not match declared ${this.opts.kind} type (${file.originalname})`,
                ),
              );
              return;
            }
            headerVerified = true;
          }
        }
        done(null, chunk);
      },
      flush: (done) => {
        if (!headerVerified) {
          const head = Buffer.concat(headerChunks);
          const ok =
            this.opts.kind === 'font'
              ? isValidFontMagic(head, ext)
              : isValidImageMagic(head, contentType);
          if (!ok) {
            done(
              ApiError.badRequest(
                `File content does not match declared ${this.opts.kind} type (${file.originalname})`,
              ),
            );
            return;
          }
          headerVerified = true;
        }
        done();
      },
    });

    const uploadPromise = storage.putStream({
      filename: file.originalname,
      stream: pass,
      contentType,
      metadata: {
        ownerId,
        scope,
        originalName: file.originalname,
        mimeType: contentType,
        variant: this.opts.variant,
      },
    });

    const cleanupThumbStreams = () => {
      if (thumbStream) {
        headerInspector.unpipe(thumbStream);
        thumbStream.destroy();
      }
      sharpThumb?.destroy();
      sharpMeta?.destroy();
    };

    let clientAborted = false;
    const onReqAborted = () => {
      clientAborted = true;
      const abortErr = new Error('Client aborted upload');
      headerInspector.destroy(abortErr);
      pass.destroy(abortErr);
      cleanupThumbStreams();
    };
    req.once('aborted', onReqAborted);

    file.stream.on('error', (err) => headerInspector.destroy(err));
    headerInspector.on('error', (err) => {
      file.stream.unpipe(headerInspector);
      file.stream.resume();
      pass.destroy(err);
      cleanupThumbStreams();
    });
    file.stream.pipe(headerInspector).pipe(pass);
    if (thumbStream) {
      headerInspector.pipe(thumbStream);
    }

    void Promise.all([uploadPromise, thumbPromise])
      .then(async ([stored, precomputedThumb]) => {
        req.off('aborted', onReqAborted);
        if (clientAborted || truncated || (file.stream as { truncated?: boolean }).truncated) {
          await storage.deleteById(stored.fileId).catch(() => undefined);
          cb(
            clientAborted
              ? ApiError.badRequest('Upload connection closed before completion')
              : new MulterError('LIMIT_FILE_SIZE', file.fieldname),
          );
          return;
        }
        cb(null, {
          gridFsFileId: stored.fileId,
          sha256: stored.sha256,
          sizeBytes: stored.sizeBytes,
          size: stored.sizeBytes,
          precomputedThumb,
        });
      })
      .catch((err) => {
        req.off('aborted', onReqAborted);
        cb(err);
      });
  }

  _removeFile(
    _req: Request,
    file: Express.Multer.File,
    cb: (error: Error | null) => void,
  ): void {
    const gridFsFileId = (file as Partial<StreamedGridFsFile>).gridFsFileId;
    if (!gridFsFileId) {
      cb(null);
      return;
    }
    void getStorage()
      .deleteById(gridFsFileId)
      .then(() => cb(null))
      .catch((err) => cb(err as Error));
  }
}

export const assetUpload = multer({
  storage: new GridFsMulterStorage({
    kind: 'image',
    resolveScope: () => 'library',
    variant: 'original',
  }),
  limits: { fileSize: MAX_ASSET_SIZE_BYTES, files: 20 },
  fileFilter: (_req, file, cb) => {
    if ((ALLOWED_ASSET_MIME_TYPES as readonly string[]).includes(file.mimetype)) {
      cb(null, true);
      return;
    }
    cb(ApiError.badRequest(`Unsupported file type: ${file.mimetype}`));
  },
});

export const generatedAssetUpload = multer({
  storage: new GridFsMulterStorage({
    kind: 'image',
    resolveScope: (req) => (req.auth?.role === 'admin' ? 'library' : 'user'),
    variant: 'original',
  }),
  limits: { fileSize: MAX_ASSET_SIZE_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if ((ALLOWED_ASSET_MIME_TYPES as readonly string[]).includes(file.mimetype)) {
      cb(null, true);
      return;
    }
    cb(ApiError.badRequest(`Unsupported file type: ${file.mimetype}`));
  },
});

/** End-user replacement images: raster only, hard 10 MB cap. */
export const replacementUpload = multer({
  storage: new GridFsMulterStorage({
    kind: 'image',
    resolveScope: () => 'user',
    variant: 'original',
  }),
  limits: { fileSize: REPLACEMENT_MAX_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = [...REPLACEMENT_MIME_TYPES] as string[];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
      return;
    }
    cb(
      ApiError.badRequest(`Replacement images must be PNG, JPG or WEBP (got ${file.mimetype})`),
    );
  },
});

export const fontUpload = multer({
  storage: new GridFsMulterStorage({
    kind: 'font',
    resolveScope: () => 'font',
    variant: 'font',
  }),
  limits: { fileSize: MAX_FONT_SIZE_BYTES, files: 8 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if ((FONT_EXTENSIONS as readonly string[]).includes(ext)) {
      cb(null, true);
      return;
    }
    cb(ApiError.badRequest(`Unsupported font file: ${ext || file.originalname}`));
  },
});
