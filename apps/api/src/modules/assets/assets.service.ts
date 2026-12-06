/**
 * FILE PURPOSE:
 * Digital asset processing, optimization, and MongoDB GridFS indexing service.
 *
 * MAIN RESPONSIBILITY:
 * Ingests streamed or buffered uploads into MongoDB GridFS (roohaeImages),
 * generates optimized WebP thumbnails using Sharp streams, enforces SHA-256 deduplication
 * scoped by owner, verifies access permissions, and persists Asset metadata in MongoDB.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/assets/assets.routes.ts (calls service methods)
 * - apps/api/src/storage/index.ts (MongoGridFSStorageProvider)
 * - apps/api/src/modules/assets/asset.model.ts (persists Asset metadata)
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { collectAssetIds, type Asset, type AssetKind, type Role } from '@roohae/shared';
import { getStorage } from '../../storage';
import { ApiError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { isValidImageMagic, sanitizeSvg } from '../../lib/media-security';
import { signMediaToken } from '../../lib/tokens';
import type { PageParams } from '../../lib/http';
import type { StreamedGridFsFile } from '../../middlewares/upload.middleware';
import { AssetModel, type AssetDocument, type AssetScope } from './asset.model';
import { activityService } from '../activity/activity.service';

/**
 * Matches global-library assets, including records created before the
 * `scope` field existed (which were admin uploads unless their folder
 * marks them as user replacements or generated thumbnails).
 */
const LIBRARY_SCOPE_FILTER = {
  $or: [
    { scope: 'library' },
    { scope: { $exists: false }, folder: { $nin: ['user-replacements', 'thumbnails'] } },
  ],
};

const THUMBNAIL_MAX = 480;

export interface AssetViewer {
  userId: string;
  role: Role;
}

function kindFromMime(mime: string): AssetKind {
  if (mime === 'image/svg+xml') return 'icon';
  if (mime.startsWith('image/')) return 'image';
  return 'element';
}

/**
 * Logical content-addressed key scoped to the uploader. The owner is part of the
 * key hash so identical bytes uploaded by different accounts remain distinct Asset
 * documents with independent ownership and access control.
 */
function ownerScopedKey(prefix: string, originalName: string, sha256: string, ownerId: string): string {
  const scoped = crypto
    .createHash('sha256')
    .update(sha256)
    .update(ownerId)
    .digest('hex')
    .slice(0, 16);
  const ext = path.extname(originalName).toLowerCase() || '';
  return `${prefix}/${scoped}${ext}`;
}

/** Legacy key derivation from raw buffer (for backward-compatible dedupe with pre-GridFS rows). */
function legacyKeyFromBuffer(prefix: string, originalName: string, buffer: Buffer, ownerId: string): string {
  const hash = crypto
    .createHash('sha256')
    .update(buffer)
    .update(ownerId)
    .digest('hex')
    .slice(0, 16);
  const ext = path.extname(originalName).toLowerCase() || '';
  return `${prefix}/${hash}${ext}`;
}

export function isPrivateAssetDoc(doc: Pick<AssetDocLike, 'scope' | 'folder' | 'projectId'>): boolean {
  if (doc.scope === 'user') return true;
  if (doc.scope === 'system' && (doc.projectId || doc.folder === 'user-replacements')) return true;
  return false;
}

interface AssetDocLike {
  scope: AssetScope;
  folder?: string;
  projectId?: unknown;
}

export function serializeAsset(doc: AssetDocument, viewer?: AssetViewer): Asset {
  const storage = getStorage();
  const json = doc.toJSON() as unknown as Asset;
  const needsToken = isPrivateAssetDoc(doc) && viewer;
  const token = needsToken ? signMediaToken(viewer.userId, viewer.role, doc.id) : undefined;

  return {
    ...json,
    url: storage.publicAssetUrl(doc.id, { token }),
    variants: (json.variants ?? []).map((v) => ({
      ...v,
      url: storage.publicAssetUrl(doc.id, { variant: v.name, token }),
    })),
  };
}

export class AssetsService {
  /**
   * Generate a WebP thumbnail stream directly from an existing GridFS file
   * without buffering the full original image in RAM.
   */
  private async createRasterThumbnailInGridFs(opts: {
    sourceGridFsFileId: string;
    mimeType: string;
    assetId: string;
    ownerId: string;
    scope: AssetScope;
    originalName: string;
    thumbKey: string;
    projectId?: string;
    templateId?: string;
  }): Promise<{
    width?: number;
    height?: number;
    variant?: {
      name: string;
      key: string;
      gridFsFileId: string;
      sha256: string;
      mimeType: string;
      width?: number;
      height?: number;
      sizeBytes: number;
    };
  }> {
    const storage = getStorage();
    let width: number | undefined;
    let height: number | undefined;

    try {
      const metaStream = storage.openDownloadStream(opts.sourceGridFsFileId);
      const metaSharp = sharp({
        failOn: 'none',
        animated: opts.mimeType === 'image/gif',
      });
      const metaPromise = metaSharp.metadata();
      await pipeline(metaStream, metaSharp);
      const meta = await metaPromise;
      width = meta.width;
      height = meta.height;

      const resizeStream = storage.openDownloadStream(opts.sourceGridFsFileId);
      const transformer = sharp({ failOn: 'none' })
        .resize(THUMBNAIL_MAX, THUMBNAIL_MAX, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 });

      resizeStream.on('error', (err) => transformer.destroy(err));
      const thumbSource = resizeStream.pipe(transformer);

      const thumbStored = await storage.putStream({
        filename: `${path.parse(opts.originalName).name}.webp`,
        stream: thumbSource,
        contentType: 'image/webp',
        metadata: {
          assetId: opts.assetId,
          ownerId: opts.ownerId,
          scope: opts.scope,
          originalName: `${path.parse(opts.originalName).name}.webp`,
          mimeType: 'image/webp',
          variant: 'thumbnail',
          storageKey: opts.thumbKey,
          projectId: opts.projectId,
          templateId: opts.templateId,
        },
      });

      const thumbMetaStream = storage.openDownloadStream(thumbStored.fileId);
      const thumbMetaSharp = sharp({ failOn: 'none' });
      const thumbMetaPromise = thumbMetaSharp.metadata();
      await pipeline(thumbMetaStream, thumbMetaSharp);
      const thumbMeta = await thumbMetaPromise;

      await storage.updateMetadata(thumbStored.fileId, {
        width: thumbMeta.width,
        height: thumbMeta.height,
      });

      return {
        width,
        height,
        variant: {
          name: 'thumbnail',
          key: opts.thumbKey,
          gridFsFileId: thumbStored.fileId,
          sha256: thumbStored.sha256,
          mimeType: 'image/webp',
          width: thumbMeta.width,
          height: thumbMeta.height,
          sizeBytes: thumbStored.sizeBytes,
        },
      };
    } catch (err) {
      logger.warn(
        { err, file: opts.originalName },
        'Thumbnail generation failed; original stored in GridFS',
      );
      return { width, height };
    }
  }

  /**
   * Finalize an upload that Multer has already streamed straight into GridFS.
   * Performs owner-scoped SHA-256 deduplication, derives WebP thumbnail via stream,
   * and writes Asset metadata with compensating GridFS cleanup on failure.
   */
  async uploadFromGridFs(
    ownerId: string,
    file: StreamedGridFsFile,
    options: {
      tags?: string[];
      folder?: string;
      kind?: AssetKind;
      actorRole?: Role;
      scope?: AssetScope;
      projectId?: string;
      templateId?: string;
      uploadOperationId?: string;
    } = {},
  ): Promise<Asset> {
    const storage = getStorage();
    const scope: AssetScope = options.scope ?? 'library';
    const viewer: AssetViewer = { userId: ownerId, role: options.actorRole ?? 'admin' };
    const kind = options.kind ?? kindFromMime(file.mimetype);
    const key = ownerScopedKey('assets/originals', file.originalname, file.sha256, ownerId);

    if (options.uploadOperationId) {
      const existingByOp = await AssetModel.findOne({
        uploadedBy: ownerId,
        uploadOperationId: options.uploadOperationId,
      }).exec();
      if (existingByOp && existingByOp.gridFsFileId && (await storage.findFileById(existingByOp.gridFsFileId))) {
        await storage.deleteById(file.gridFsFileId).catch(() => undefined);
        return serializeAsset(existingByOp, viewer);
      }
    }

    // Per-owner SHA-256 deduplication: delete newly streamed duplicate if existing GridFS file is healthy.
    const existing = await AssetModel.findOne({ sha256: file.sha256, uploadedBy: ownerId }).exec();
    if (existing && existing.gridFsFileId && (await storage.findFileById(existing.gridFsFileId))) {
      await storage.deleteById(file.gridFsFileId).catch(() => undefined);
      return serializeAsset(existing, viewer);
    }

    const assetId = new mongoose.Types.ObjectId();
    const assetIdStr = assetId.toHexString();
    let thumbGridFsId: string | undefined;

    try {
      const thumbKey = key
        .replace('assets/originals', 'assets/thumbnails')
        .replace(/\.[^.]+$/, '.webp');

      let width: number | undefined;
      let height: number | undefined;
      const variants: NonNullable<
        Awaited<ReturnType<AssetsService['createRasterThumbnailInGridFs']>>['variant']
      >[] = [];

      const isRaster = file.mimetype.startsWith('image/') && file.mimetype !== 'image/svg+xml';
      if (isRaster) {
        if (file.precomputedThumb?.buffer) {
          const pre = file.precomputedThumb;
          width = pre.origWidth;
          height = pre.origHeight;
          const thumbStored = await storage.put({
            filename: `${path.basename(file.originalname, path.extname(file.originalname))}-thumb.webp`,
            body: pre.buffer,
            contentType: 'image/webp',
            metadata: {
              ownerId,
              scope,
              assetId: assetIdStr,
              variant: 'thumbnail',
              storageKey: thumbKey,
              mimeType: 'image/webp',
              originalName: `${path.basename(file.originalname, path.extname(file.originalname))}-thumb.webp`,
              width: pre.width,
              height: pre.height,
              projectId: options.projectId,
              templateId: options.templateId,
            },
          });
          thumbGridFsId = thumbStored.fileId;
          variants.push({
            name: 'thumbnail',
            key: thumbKey,
            gridFsFileId: thumbStored.fileId,
            sha256: thumbStored.sha256,
            mimeType: 'image/webp',
            width: pre.width,
            height: pre.height,
            sizeBytes: thumbStored.sizeBytes,
          });
        } else {
          const result = await this.createRasterThumbnailInGridFs({
            sourceGridFsFileId: file.gridFsFileId,
            mimeType: file.mimetype,
            assetId: assetIdStr,
            ownerId,
            scope,
            originalName: file.originalname,
            thumbKey,
            projectId: options.projectId,
            templateId: options.templateId,
          });
          width = result.width;
          height = result.height;
          if (result.variant) {
            thumbGridFsId = result.variant.gridFsFileId;
            variants.push(result.variant);
          }
        }
      }

      let doc: AssetDocument;
      try {
        doc = await AssetModel.create({
          _id: assetId,
          scope,
          kind,
          originalName: file.originalname,
          mimeType: file.mimetype,
          key,
          ...(options.uploadOperationId ? { uploadOperationId: options.uploadOperationId } : {}),
          gridFsFileId: file.gridFsFileId,
          sha256: file.sha256,
          sizeBytes: file.sizeBytes,
          width,
          height,
          variants,
          tags: options.tags ?? [],
          folder: options.folder,
          projectId: options.projectId,
          templateId: options.templateId,
          uploadedBy: ownerId,
        });
      } catch (createErr) {
        if ((createErr as { code?: number })?.code === 11000) {
          const raced =
            (options.uploadOperationId
              ? await AssetModel.findOne({
                  uploadedBy: ownerId,
                  uploadOperationId: options.uploadOperationId,
                }).exec()
              : null) ?? (await AssetModel.findOne({ key }).exec());
          if (raced) {
            await Promise.allSettled([
              storage.deleteById(file.gridFsFileId),
              thumbGridFsId ? storage.deleteById(thumbGridFsId) : Promise.resolve(),
            ]);
            return serializeAsset(raced, viewer);
          }
        }
        throw createErr;
      }

      await Promise.all([
        storage.updateMetadata(file.gridFsFileId, {
          assetId: assetIdStr,
          width,
          height,
          storageKey: key,
          projectId: options.projectId,
          templateId: options.templateId,
        }),
        activityService.log(ownerId, options.actorRole ?? 'admin', 'asset.upload', 'asset', doc.id, {
          name: file.originalname,
          kind,
          storage: 'gridfs',
        }),
      ]);
      return serializeAsset(doc, viewer);
    } catch (err) {
      // Compensating cleanup: remove GridFS blobs if metadata write failed.
      await Promise.allSettled([
        storage.deleteById(file.gridFsFileId),
        thumbGridFsId ? storage.deleteById(thumbGridFsId) : Promise.resolve(),
      ]);
      throw err;
    }
  }

  /**
   * Persist an in-memory Buffer directly into MongoDB GridFS (used for decoded thumbnail
   * data URLs and programmatic ingestion). Original bytes are stored untouched.
   */
  async upload(
    ownerId: string,
    file: { buffer: Buffer; originalname: string; mimetype: string; size: number },
    options: {
      tags?: string[];
      folder?: string;
      kind?: AssetKind;
      actorRole?: Role;
      scope?: AssetScope;
      projectId?: string;
      templateId?: string;
    } = {},
  ): Promise<Asset> {
    const storage = getStorage();
    const scope: AssetScope = options.scope ?? 'library';
    const viewer: AssetViewer = { userId: ownerId, role: options.actorRole ?? 'admin' };
    const kind = options.kind ?? kindFromMime(file.mimetype);

    if (!isValidImageMagic(file.buffer.subarray(0, 512), file.mimetype)) {
      throw ApiError.badRequest(`Invalid image file content for ${file.mimetype}`);
    }

    const finalBuffer =
      file.mimetype === 'image/svg+xml'
        ? Buffer.from(sanitizeSvg(file.buffer.toString('utf8')), 'utf8')
        : file.buffer;

    const sha256 = crypto.createHash('sha256').update(finalBuffer).digest('hex');
    const key = ownerScopedKey('assets/originals', file.originalname, sha256, ownerId);
    const legacyKey = legacyKeyFromBuffer('assets/originals', file.originalname, finalBuffer, ownerId);

    const existing = await AssetModel.findOne({
      $or: [
        { sha256, uploadedBy: ownerId },
        { key: legacyKey, uploadedBy: ownerId },
      ],
    }).exec();
    if (existing && existing.gridFsFileId && (await storage.findFileById(existing.gridFsFileId))) {
      return serializeAsset(existing, viewer);
    }

    const assetId = new mongoose.Types.ObjectId();
    const assetIdStr = assetId.toHexString();

    const storedOriginal = await storage.put({
      filename: file.originalname,
      body: finalBuffer,
      contentType: file.mimetype,
      metadata: {
        assetId: assetIdStr,
        ownerId,
        scope,
        originalName: file.originalname,
        mimeType: file.mimetype,
        variant: 'original',
        storageKey: key,
        projectId: options.projectId,
        templateId: options.templateId,
        expectedSha256: sha256,
      },
    });

    let thumbGridFsId: string | undefined;
    try {
      const thumbKey = key
        .replace('assets/originals', 'assets/thumbnails')
        .replace(/\.[^.]+$/, '.webp');

      let width: number | undefined;
      let height: number | undefined;
      const variants: NonNullable<
        Awaited<ReturnType<AssetsService['createRasterThumbnailInGridFs']>>['variant']
      >[] = [];

      const isRaster = file.mimetype.startsWith('image/') && file.mimetype !== 'image/svg+xml';
      if (isRaster) {
        const result = await this.createRasterThumbnailInGridFs({
          sourceGridFsFileId: storedOriginal.fileId,
          mimeType: file.mimetype,
          assetId: assetIdStr,
          ownerId,
          scope,
          originalName: file.originalname,
          thumbKey,
          projectId: options.projectId,
          templateId: options.templateId,
        });
        width = result.width;
        height = result.height;
        if (result.variant) {
          thumbGridFsId = result.variant.gridFsFileId;
          variants.push(result.variant);
        }
      }

      const doc = await AssetModel.create({
        _id: assetId,
        scope,
        kind,
        originalName: file.originalname,
        mimeType: file.mimetype,
        key,
        gridFsFileId: storedOriginal.fileId,
        sha256,
        sizeBytes: finalBuffer.byteLength,
        width,
        height,
        variants,
        tags: options.tags ?? [],
        folder: options.folder,
        projectId: options.projectId,
        templateId: options.templateId,
        uploadedBy: ownerId,
      });

      await storage.updateMetadata(storedOriginal.fileId, { width, height });

      await activityService.log(ownerId, options.actorRole ?? 'admin', 'asset.upload', 'asset', doc.id, {
        name: file.originalname,
        kind,
        storage: 'gridfs',
      });
      return serializeAsset(doc, viewer);
    } catch (err) {
      await Promise.allSettled([
        storage.deleteById(storedOriginal.fileId),
        thumbGridFsId ? storage.deleteById(thumbGridFsId) : Promise.resolve(),
      ]);
      throw err;
    }
  }

  /** Store a PNG/JPEG/WEBP data URL (e.g. template/project thumbnails) in GridFS. */
  async uploadDataUrl(
    ownerId: string,
    dataUrl: string,
    name: string,
    context: { actorRole?: Role; projectId?: string; templateId?: string } = {},
  ): Promise<Asset> {
    const match = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(dataUrl);
    if (!match) throw ApiError.badRequest('Invalid image data URL');
    const [, mimetype, base64] = match;
    const buffer = Buffer.from(base64!, 'base64');
    if (buffer.byteLength > 15 * 1024 * 1024) throw ApiError.tooLarge('Thumbnail too large');
    const ext = mimetype === 'image/jpeg' ? 'jpg' : mimetype === 'image/webp' ? 'webp' : 'png';
    return this.upload(
      ownerId,
      { buffer, originalname: `${name}.${ext}`, mimetype: mimetype!, size: buffer.byteLength },
      {
        folder: 'thumbnails',
        kind: 'image',
        scope: 'system',
        actorRole: context.actorRole ?? 'admin',
        projectId: context.projectId,
        templateId: context.templateId,
      },
    );
  }

  /**
   * The global Asset Library (Uploads panel). ALWAYS scoped to admin-curated
   * library assets — user replacement images and generated thumbnails never
   * appear here, for admins or users.
   */
  async paginate(
    params: PageParams,
    filters: { kind?: string; folder?: string } = {},
    viewer?: AssetViewer,
  ) {
    const filter: Record<string, unknown> = { $and: [LIBRARY_SCOPE_FILTER] };
    if (filters.kind) filter.kind = filters.kind;
    if (filters.folder) filter.folder = filters.folder;
    if (params.search) {
      (filter.$and as unknown[]).push({
        $or: [
          { originalName: { $regex: params.search, $options: 'i' } },
          { tags: { $regex: params.search, $options: 'i' } },
        ],
      });
    }
    const [items, total] = await Promise.all([
      AssetModel.find(filter).sort(params.sort).skip(params.skip).limit(params.limit).exec(),
      AssetModel.countDocuments(filter).exec(),
    ]);
    return { items: items.map((d) => serializeAsset(d, viewer)), total };
  }

  async getMany(ids: string[], viewer?: AssetViewer): Promise<Asset[]> {
    const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!validIds.length) return [];
    const docs = await AssetModel.find({ _id: { $in: validIds } }).exec();
    return docs.map((d) => serializeAsset(d, viewer));
  }

  /**
   * Resolve asset ids for an END USER. Users must never enumerate the admin
   * library or other users' uploads, so the allowed set is strictly:
   *   assets referenced by one of THEIR OWN projects (projectId)
   *   ∪ assets referenced by a PUBLISHED template (templateId — draft
   *     sessions before the first manual save)
   *   ∪ assets they uploaded themselves (replacement images).
   * Anything outside that set is silently omitted.
   */
  async resolveForUser(
    userId: string,
    ids: string[],
    scope: { projectId?: string; templateId?: string } = {},
  ): Promise<Asset[]> {
    const allowed = new Set<string>();
    const viewer: AssetViewer = { userId, role: 'user' };

    const requested = [...new Set(ids)].filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!requested.length) return [];

    const [project, template, docs] = await Promise.all([
      scope.projectId
        ? import('../projects/project.model').then(({ ProjectModel }) =>
            ProjectModel.findById(scope.projectId).select('userId document').lean().exec(),
          )
        : Promise.resolve(null),
      scope.templateId
        ? import('../templates/template.model').then(({ TemplateModel }) =>
            TemplateModel.findById(scope.templateId).select('status document').lean().exec(),
          )
        : Promise.resolve(null),
      AssetModel.find({ _id: { $in: requested } }).exec(),
    ]);

    if (project && String(project.userId) === userId) {
      for (const id of collectAssetIds(project.document)) allowed.add(id);
    }
    if (template && template.status === 'published') {
      for (const id of collectAssetIds(template.document)) allowed.add(id);
    }

    return docs
      .filter((doc) => allowed.has(doc.id) || String(doc.uploadedBy) === userId)
      .map((doc) => serializeAsset(doc, viewer));
  }

  /** Assets uploaded by this user (their replacement images). */
  async listOwned(userId: string, params: PageParams) {
    const filter: Record<string, unknown> = { uploadedBy: userId };
    if (params.search) filter.originalName = { $regex: params.search, $options: 'i' };
    const [items, total] = await Promise.all([
      AssetModel.find(filter).sort(params.sort).skip(params.skip).limit(params.limit).exec(),
      AssetModel.countDocuments(filter).exec(),
    ]);
    const viewer: AssetViewer = { userId, role: 'user' };
    return { items: items.map((d) => serializeAsset(d, viewer)), total };
  }

  /**
   * True when every id is usable by this user in a project document.
   * Assets not inherited from the template must be the user's OWN
   * replacement uploads — the admin library, other users' uploads, system
   * files and unknown ids are all rejected.
   */
  async usableByUser(userId: string, ids: string[]): Promise<boolean> {
    if (!ids.length) return true;
    const unique = [...new Set(ids)];
    if (!unique.every((id) => mongoose.Types.ObjectId.isValid(id))) return false;
    const count = await AssetModel.countDocuments({
      _id: { $in: unique },
      uploadedBy: userId,
    }).exec();
    return count === unique.length;
  }

  /** Check whether a user owns a project referencing a specific asset. */
  async userHasProjectAccessToAsset(userId: string, assetId: string): Promise<boolean> {
    const { ProjectModel } = await import('../projects/project.model');
    const exists = await ProjectModel.exists({
      userId,
      $or: [
        { thumbnailAssetId: assetId },
        { 'document.pages.objects.assetId': assetId },
        { 'document.pages.backgroundAssetId': assetId },
        { 'document.pages.objects.allowedAssetIds': assetId },
      ],
    });
    return Boolean(exists);
  }

  async findByIdOrThrow(id: string): Promise<AssetDocument> {
    if (!mongoose.Types.ObjectId.isValid(id)) throw ApiError.notFound('Asset');
    const doc = await AssetModel.findById(id).exec();
    if (!doc) throw ApiError.notFound('Asset');
    return doc;
  }

  async remove(adminId: string, id: string): Promise<void> {
    const doc = await this.findByIdOrThrow(id);

    const [{ TemplateModel }, { ProjectModel }] = await Promise.all([
      import('../templates/template.model'),
      import('../projects/project.model'),
    ]);
    const [inTemplate, inProject] = await Promise.all([
      TemplateModel.exists({
        $or: [
          { thumbnailAssetId: id },
          { 'document.pages.backgroundAssetId': id },
          { 'document.pages.objects.assetId': id },
          { 'document.pages.objects.allowedAssetIds': id },
          { 'draftDocument.pages.backgroundAssetId': id },
          { 'draftDocument.pages.objects.assetId': id },
          { 'draftDocument.pages.objects.allowedAssetIds': id },
        ],
      }),
      ProjectModel.exists({
        $or: [
          { thumbnailAssetId: id },
          { 'document.pages.backgroundAssetId': id },
          { 'document.pages.objects.assetId': id },
        ],
      }),
    ]);
    if (inTemplate || inProject) {
      throw ApiError.conflict(
        'This asset is currently referenced by one or more templates or user designs and cannot be deleted.',
      );
    }

    const storage = getStorage();

    await Promise.allSettled([
      doc.gridFsFileId ? storage.deleteById(doc.gridFsFileId) : storage.deleteByKey(doc.key),
      ...doc.variants.map((v) =>
        v.gridFsFileId ? storage.deleteById(v.gridFsFileId) : storage.deleteByKey(v.key),
      ),
    ]);
    await doc.deleteOne();
    await activityService.log(adminId, 'admin', 'asset.delete', 'asset', id);
  }
}

export const assetsService = new AssetsService();
