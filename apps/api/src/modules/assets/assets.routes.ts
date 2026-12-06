/**
 * FILE PURPOSE:
 * Express route definitions for asset management, GridFS streaming uploads,
 * runtime resolution, and authorized content delivery.
 *
 * MAIN RESPONSIBILITY:
 * Exposes endpoints for paginating library assets (admin), querying user uploads (/mine),
 * resolving referenced asset IDs to loadable GridFS content URLs (/resolve),
 * streaming multipart uploads directly into GridFS, and streaming GridFS content (/content).
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/routes.ts (mounts assetsRoutes at /api/v1/assets)
 * - apps/api/src/modules/assets/assets.service.ts (business logic)
 * - apps/api/src/storage/gridfs.storage.ts (GridFS streaming)
 */

import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../../middlewares/auth.middleware';
import {
  assetUpload,
  generatedAssetUpload,
  replacementUpload,
  type StreamedGridFsFile,
} from '../../middlewares/upload.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { asyncHandler, buildMeta, created, ok, parsePagination } from '../../lib/http';
import { ApiError } from '../../lib/errors';
import { verifyAccessToken, verifyMediaToken } from '../../lib/tokens';
import { getStorage } from '../../storage';
import { AssetModel, type AssetDocument } from './asset.model';
import { assetsService, isPrivateAssetDoc, serializeAsset } from './assets.service';

export const assetsRoutes = Router();

/**
 * Verify access to an asset's binary stream.
 * - Library assets and published-template thumbnails are accessible for canvas/gallery rendering.
 * - Private user assets, draft/archived template thumbnails, and user-project thumbnails require
 *   either a valid Authorization Bearer token (admin, owner, or project-authorized user) OR a
 *   valid asset-scoped read token (?token=...).
 */
export async function assertCanStreamAsset(req: Request, asset: AssetDocument): Promise<boolean> {
  let isPrivate = isPrivateAssetDoc(asset);

  if (!isPrivate && asset.scope === 'system' && asset.templateId) {
    const { TemplateModel } = await import('../templates/template.model');
    const tpl = await TemplateModel.findById(asset.templateId).select('status').lean().exec();
    if (tpl && tpl.status !== 'published') {
      isPrivate = true;
    }
  }

  if (!isPrivate && asset.scope === 'system' && !asset.templateId && !asset.projectId) {
    // Legacy system asset without back-pointer: check if attached to a user project thumbnail.
    const { ProjectModel } = await import('../projects/project.model');
    const projectMatch = await ProjectModel.exists({
      $or: [
        { thumbnailAssetId: asset.id },
        { thumbnailUrl: { $regex: asset.id } },
      ],
    });
    if (projectMatch) isPrivate = true;
  }

  if (!isPrivate) return false;

  const queryToken = typeof req.query.token === 'string' ? req.query.token : undefined;
  if (queryToken) {
    const payload = verifyMediaToken(queryToken);
    if (payload.assetId !== asset.id) {
      throw ApiError.forbidden('Media token is not valid for this asset');
    }
    if (payload.role === 'admin' || String(asset.uploadedBy) === payload.sub) {
      return true;
    }
    if (await assetsService.userHasProjectAccessToAsset(payload.sub, asset.id)) {
      return true;
    }
    throw ApiError.forbidden('You do not have access to this private asset');
  }

  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw ApiError.unauthorized('Authentication required to access private asset');
  }
  const auth = verifyAccessToken(header.slice(7));
  if (auth.role === 'admin' || String(asset.uploadedBy) === auth.sub) {
    return true;
  }
  if (await assetsService.userHasProjectAccessToAsset(auth.sub, asset.id)) {
    return true;
  }
  throw ApiError.forbidden('You do not have access to this private asset');
}

export async function streamAssetContent(
  req: Request,
  res: Response,
  next: NextFunction,
  asset: AssetDocument,
  variantName?: string,
): Promise<void> {
  const isPrivate = await assertCanStreamAsset(req, asset);
  const storage = getStorage();

  let targetFileId = asset.gridFsFileId;
  let targetKey = asset.key;
  let fallbackMime = asset.mimeType;

  if (variantName) {
    const variant = asset.variants.find((v) => v.name === variantName);
    if (!variant) {
      throw ApiError.notFound(`Asset variant "${variantName}"`);
    }
    targetFileId = variant.gridFsFileId;
    targetKey = variant.key;
    fallbackMime = variant.mimeType ?? (variantName === 'thumbnail' ? 'image/webp' : asset.mimeType);
  }

  const fileInfo = targetFileId
    ? await storage.findFileById(targetFileId)
    : await storage.findFileByKey(targetKey);

  if (!fileInfo) {
    throw ApiError.notFound('Asset binary in GridFS');
  }

  const etag = fileInfo.sha256 ? `"${fileInfo.sha256}"` : undefined;
  if (etag && req.headers['if-none-match'] === etag) {
    res.setHeader('ETag', etag);
    res.setHeader(
      'Cache-Control',
      isPrivate ? 'private, max-age=3600, must-revalidate' : 'public, max-age=31536000, immutable',
    );
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.status(304).end();
    return;
  }

  const contentType = fileInfo.contentType || fallbackMime;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', String(fileInfo.sizeBytes));
  res.setHeader(
    'Cache-Control',
    isPrivate ? 'private, max-age=3600, must-revalidate' : 'public, max-age=31536000, immutable',
  );
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (etag) res.setHeader('ETag', etag);
  if (contentType === 'image/svg+xml') {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  }

  const stream = storage.openDownloadStream(fileInfo.fileId);
  stream.on('error', (err) => {
    if (!res.headersSent) {
      next(err);
    } else {
      res.destroy(err);
    }
  });
  stream.pipe(res);
}

/** Stream binary content (original or ?variant=thumbnail) directly from MongoDB GridFS. */
assetsRoutes.get(
  '/:id/content',
  asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
    const asset = await assetsService.findByIdOrThrow(req.params.id!);
    const variant = typeof req.query.variant === 'string' && req.query.variant ? req.query.variant : undefined;
    await streamAssetContent(req, res, next, asset, variant);
  }),
);

/** The global Asset Library (Uploads panel). ADMIN ONLY. */
assetsRoutes.get(
  '/',
  ...requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parsePagination(req);
    const { items, total } = await assetsService.paginate(
      params,
      {
        kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
        folder: typeof req.query.folder === 'string' ? req.query.folder : undefined,
      },
      { userId: req.auth!.userId, role: req.auth!.role },
    );
    ok(res, items, buildMeta(params.page, params.limit, total));
  }),
);

/** A user's own replacement uploads. */
assetsRoutes.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    const params = parsePagination(req);
    const { items, total } = await assetsService.listOwned(req.auth!.userId, params);
    ok(res, items, buildMeta(params.page, params.limit, total));
  }),
);

/** Resolve assetIds referenced by a design document to GridFS content URLs. */
assetsRoutes.post(
  '/resolve',
  requireAuth,
  validate(
    z.object({
      ids: z.array(z.string()).max(500),
      projectId: z.string().optional(),
      templateId: z.string().optional(),
    }),
  ),
  asyncHandler(async (req: Request, res: Response) => {
    if (req.auth!.role === 'admin') {
      ok(
        res,
        await assetsService.getMany(req.body.ids, {
          userId: req.auth!.userId,
          role: req.auth!.role,
        }),
      );
      return;
    }
    ok(
      res,
      await assetsService.resolveForUser(req.auth!.userId, req.body.ids, {
        projectId: req.body.projectId,
        templateId: req.body.templateId,
      }),
    );
  }),
);

/** Admin library upload — streams originals into MongoDB GridFS. */
assetsRoutes.post(
  '/',
  ...requireAdmin,
  assetUpload.array('files', 20),
  asyncHandler(async (req: Request, res: Response) => {
    const files = req.files as StreamedGridFsFile[] | undefined;
    if (!files?.length) throw ApiError.badRequest('No files uploaded');
    const tags =
      typeof req.body.tags === 'string'
        ? req.body.tags
            .split(',')
            .map((t: string) => t.trim())
            .filter(Boolean)
        : [];
    const folder = typeof req.body.folder === 'string' && req.body.folder ? req.body.folder : undefined;

    const results = [];
    for (const file of files) {
      results.push(
        await assetsService.uploadFromGridFs(req.auth!.userId, file, {
          tags,
          folder,
          actorRole: req.auth!.role,
          scope: 'library',
        }),
      );
    }
    created(res, results);
  }),
);

/**
 * Generated editor asset upload (e.g., background-removed PNG, drawn/uploaded signature).
 * Stores the image binary in GridFS so DesignDocument persists only the assetId.
 */
assetsRoutes.post(
  '/generated',
  requireAuth,
  generatedAssetUpload.single('file'),
  asyncHandler(async (req: Request, res: Response) => {
    const file = req.file as StreamedGridFsFile | undefined;
    if (!file) throw ApiError.badRequest('No file uploaded');

    const purpose = typeof req.body.purpose === 'string' ? req.body.purpose : 'generated';
    const folder = purpose === 'signature' ? 'signatures' : 'generated';
    const isAdmin = req.auth!.role === 'admin';
    const projectId =
      typeof req.body.projectId === 'string' && req.body.projectId ? req.body.projectId : undefined;
    const templateId =
      typeof req.body.templateId === 'string' && req.body.templateId ? req.body.templateId : undefined;

    const asset = await assetsService.uploadFromGridFs(req.auth!.userId, file, {
      folder,
      actorRole: req.auth!.role,
      scope: isAdmin ? 'system' : 'user',
      projectId,
      templateId,
    });
    created(res, asset);
  }),
);

/**
 * End-user replacement image upload. Private asset stored in GridFS owned by the user.
 * Always responds with an array.
 */
assetsRoutes.post(
  '/replacements',
  requireAuth,
  asyncHandler(async (req: Request, res: Response, next) => {
    const opHeader = req.headers['x-upload-operation-id'];
    const operationId = typeof opHeader === 'string' && opHeader.trim() ? opHeader.trim().slice(0, 120) : undefined;
    if (operationId) {
      const existing = await AssetModel.findOne({
        uploadedBy: req.auth!.userId,
        uploadOperationId: operationId,
      }).exec();
      if (existing) {
        const storage = getStorage();
        if (existing.gridFsFileId && (await storage.findFileById(existing.gridFsFileId))) {
          created(res, [serializeAsset(existing, { userId: req.auth!.userId, role: req.auth!.role })]);
          return;
        }
      }
    }
    next();
  }),
  replacementUpload.single('file'),
  asyncHandler(async (req: Request, res: Response) => {
    const file = req.file as StreamedGridFsFile | undefined;
    if (!file) throw ApiError.badRequest('No file uploaded');

    const opHeader = req.headers['x-upload-operation-id'];
    const uploadOperationId =
      typeof opHeader === 'string' && opHeader.trim() ? opHeader.trim().slice(0, 120) : undefined;

    const options = {
      folder: 'user-replacements',
      actorRole: req.auth!.role,
      scope: 'user' as const,
      uploadOperationId,
    };

    created(res, [await assetsService.uploadFromGridFs(req.auth!.userId, file, options)]);
  }),
);

assetsRoutes.delete(
  '/:id',
  ...requireAdmin,
  asyncHandler(async (req: Request, res: Response) => {
    await assetsService.remove(req.auth!.userId, req.params.id!);
    ok(res, { deleted: true });
  }),
);
