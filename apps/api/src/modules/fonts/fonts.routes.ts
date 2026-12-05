/**
 * FILE PURPOSE:
 * Express route declarations for typography font catalog, GridFS uploads, and binary delivery.
 *
 * MAIN RESPONSIBILITY:
 * Exposes GET / (retrieves active fonts), multipart POST / (streams font files into GridFS),
 * GET /:id/faces/:index/content (streams font binary from GridFS), PATCH /:id/active, and DELETE /:id.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/routes.ts (mounts fontsRoutes at /api/v1/fonts)
 * - apps/api/src/modules/fonts/fonts.service.ts (business logic)
 * - packages/editor-sdk/src/fonts.ts (loads returned font faces into the browser)
 */

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../../middlewares/auth.middleware';
import { fontUpload, type StreamedGridFsFile } from '../../middlewares/upload.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { asyncHandler, created, ok } from '../../lib/http';
import { ApiError } from '../../lib/errors';
import { getStorage } from '../../storage';
import { fontsService } from './fonts.service';

export const fontsRoutes = Router();

/** Stream a font face binary directly from MongoDB GridFS for browser FontFace API. */
fontsRoutes.get(
  '/:id/faces/:index/content',
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const font = await fontsService.findByIdOrThrow(req.params.id!);
    const faceIndex = Number(req.params.index);
    if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex >= font.faces.length) {
      throw ApiError.notFound('Font face');
    }

    const face = font.faces[faceIndex]!;
    const storage = getStorage();
    const fileInfo = face.gridFsFileId
      ? await storage.findFileById(face.gridFsFileId)
      : await storage.findFileByKey(face.key);

    if (!fileInfo) {
      throw ApiError.notFound('Font binary in GridFS');
    }

    const etag = fileInfo.sha256 ? `"${fileInfo.sha256}"` : undefined;
    if (etag && req.headers['if-none-match'] === etag) {
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.status(304).end();
      return;
    }

    res.setHeader('Content-Type', face.mimeType || fileInfo.contentType);
    res.setHeader('Content-Length', String(fileInfo.sizeBytes));
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (etag) res.setHeader('ETag', etag);

    const stream = storage.openDownloadStream(fileInfo.fileId);
    stream.on('error', (err) => {
      if (!res.headersSent) next(err);
      else res.destroy(err);
    });
    stream.pipe(res);
  }),
);

// Users need active fonts to render text in their projects.
fontsRoutes.get(
  '/',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const activeOnly = req.auth!.role !== 'admin' || req.query.active === 'true';
    ok(res, await fontsService.list(activeOnly));
  }),
);

fontsRoutes.post(
  '/',
  ...requireAdmin,
  fontUpload.array('files', 8),
  asyncHandler(async (req: Request, res: Response) => {
    const files = req.files as StreamedGridFsFile[] | undefined;
    if (!files?.length) throw ApiError.badRequest('No font files uploaded');
    const family = typeof req.body.family === 'string' ? req.body.family.trim() : '';
    if (family.length < 2) throw ApiError.badRequest('Font family name is required');
    created(res, await fontsService.uploadFromGridFs(req.auth!.userId, family, files));
  }),
);

fontsRoutes.patch(
  '/:id/active',
  ...requireAdmin,
  validate(z.object({ isActive: z.boolean() })),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await fontsService.setActive(req.auth!.userId, req.params.id!, req.body.isActive));
  }),
);

fontsRoutes.delete(
  '/:id',
  ...requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    await fontsService.remove(req.auth!.userId, req.params.id!);
    ok(res, { deleted: true });
  }),
);
