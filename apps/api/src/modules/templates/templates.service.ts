/**
 * FILE PURPOSE:
 * Manages administrative master templates, draft isolation, immutable published versions,
 * version history & rollback, asset/GridFS verification, and safe user propagation.
 */

import { randomUUID } from 'node:crypto';
import {
  collectAssetIds,
  collectFontFamilies,
  createEmptyDocument,
  designDocumentSchema,
  toPixels,
  type CreateTemplateInput,
  type DesignDocument,
  type PublishTemplateInput,
  type Role,
  type SyncTemplateThumbnailInput,
  type TemplateStatus,
  type UpdateTemplateInput,
} from '@roohae/shared';
import { ApiError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { uniqueSlug } from '../../lib/slug';
import { signMediaToken } from '../../lib/tokens';
import { hashDesignDocument } from '../../lib/document-hash';
import type { PageParams } from '../../lib/http';
import { TemplateModel, type TemplateDocument } from './template.model';
import { TemplateVersionModel, type TemplateVersionDocument } from './template-version.model';
import { ProjectModel } from '../projects/project.model';
import { CategoryModel } from '../categories/category.model';
import { AssetModel } from '../assets/asset.model';
import { assetsService } from '../assets/assets.service';
import { activityService } from '../activity/activity.service';
import { getStorage } from '../../storage';

const VALID_TRANSITIONS: Record<TemplateStatus, TemplateStatus[]> = {
  draft: ['published', 'archived'],
  published: ['draft', 'archived'],
  archived: ['draft'],
};

interface TemplateViewer {
  userId: string;
  role: Role;
}

function serializeTemplateJson(
  doc: TemplateDocument | Record<string, unknown>,
  viewer?: TemplateViewer,
): Record<string, unknown> {
  const json =
    typeof (doc as TemplateDocument).toJSON === 'function'
      ? ((doc as TemplateDocument).toJSON() as Record<string, unknown>)
      : { ...(doc as Record<string, unknown>) };

  const isAdmin = viewer?.role === 'admin';
  json.revision = typeof json.revision === 'number' ? json.revision : 0;

  if (isAdmin) {
    const draftDoc = json.draftDocument ?? json.document;
    if (draftDoc !== undefined) {
      json.document = draftDoc;
    }
    json.draftRevision =
      typeof json.draftRevision === 'number' ? json.draftRevision : json.revision;
    json.publishedVersionNumber =
      typeof json.publishedVersionNumber === 'number' ? json.publishedVersionNumber : 0;
    json.hasUnpublishedChanges = Boolean(json.hasUnpublishedChanges);

    const activeThumbId =
      typeof json.draftThumbnailAssetId === 'string' && json.draftThumbnailAssetId
        ? json.draftThumbnailAssetId
        : (json.thumbnailAssetId as string | undefined);

    if (activeThumbId) {
      const isPublishedClean =
        json.status === 'published' && !json.hasUnpublishedChanges && activeThumbId === json.thumbnailAssetId;
      const token =
        !isPublishedClean && viewer
          ? signMediaToken(viewer.userId, viewer.role, activeThumbId)
          : undefined;
      json.thumbnailAssetId = activeThumbId;
      json.thumbnailUrl = getStorage().publicAssetUrl(activeThumbId, {
        variant: 'thumbnail',
        token,
      });
    }
  } else {
    delete json.draftDocument;
    delete json.draftAssetIds;
    delete json.draftFontFamilies;
    delete json.draftThumbnailAssetId;
    delete json.draftThumbnailUrl;
    delete json.draftThumbnailRevision;
    delete json.draftRevision;
    delete json.hasUnpublishedChanges;
    delete json.publishLockId;

    if (typeof json.thumbnailAssetId === 'string' && json.thumbnailAssetId) {
      const isPublished = json.status === 'published';
      const token =
        !isPublished && viewer
          ? signMediaToken(viewer.userId, viewer.role, json.thumbnailAssetId)
          : undefined;
      json.thumbnailUrl = getStorage().publicAssetUrl(json.thumbnailAssetId, {
        variant: 'thumbnail',
        token,
      });
    }
  }

  delete json.publishLockId;
  return json;
}

function serializeVersionJson(
  doc: TemplateVersionDocument | Record<string, unknown>,
  viewer?: TemplateViewer,
): Record<string, unknown> {
  const json =
    typeof (doc as TemplateVersionDocument).toJSON === 'function'
      ? ((doc as TemplateVersionDocument).toJSON() as Record<string, unknown>)
      : { ...(doc as Record<string, unknown>) };

  const pubBy = json.publishedBy as Record<string, unknown> | string | undefined;
  if (pubBy && typeof pubBy === 'object') {
    json.publishedByUser = {
      id: String(pubBy._id ?? pubBy.id),
      name: String(pubBy.name ?? 'Admin'),
      email: String(pubBy.email ?? ''),
    };
    json.publishedBy = String(pubBy._id ?? pubBy.id);
  }

  if (typeof json.thumbnailAssetId === 'string' && json.thumbnailAssetId) {
    const token = viewer
      ? signMediaToken(viewer.userId, viewer.role, json.thumbnailAssetId)
      : undefined;
    json.thumbnailUrl = getStorage().publicAssetUrl(json.thumbnailAssetId, {
      variant: 'thumbnail',
      token,
    });
  }
  return json;
}

export class TemplatesService {
  async create(adminId: string, input: CreateTemplateInput) {
    const category = await CategoryModel.findById(input.categoryId).exec();
    if (!category) throw ApiError.notFound('Category');

    const pxWidth = toPixels(input.width, input.unit);
    const pxHeight = toPixels(input.height, input.unit);
    const emptyDoc = createEmptyDocument(pxWidth, pxHeight);

    const template = await TemplateModel.create({
      ...input,
      slug: uniqueSlug(input.title),
      document: emptyDoc,
      draftDocument: structuredClone(emptyDoc),
      draftRevision: 0,
      publishedVersionNumber: 0,
      hasUnpublishedChanges: false,
      createdBy: adminId,
    });
    await activityService.log(adminId, 'admin', 'template.create', 'template', template.id, {
      title: template.title,
    });
    return serializeTemplateJson(template, { userId: adminId, role: 'admin' });
  }

  async update(adminId: string, id: string, input: UpdateTemplateInput) {
    if (input.thumbnail !== undefined && input.document === undefined) {
      throw ApiError.badRequest('Thumbnail updates must include the matching design document');
    }

    const existing = await TemplateModel.findById(id).exec();
    if (!existing) throw ApiError.notFound('Template');

    const currentRevision = existing.revision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw ApiError.conflict(
        'This template was updated in another session. Reload the latest version before saving.',
        { serverRevision: currentRevision, updatedAt: existing.updatedAt },
      );
    }

    const setFields: Record<string, unknown> = {};
    if (input.title !== undefined) setFields.title = input.title;
    if (input.tags !== undefined) setFields.tags = input.tags;
    if (input.categoryId !== undefined) {
      const category = await CategoryModel.findById(input.categoryId).exec();
      if (!category) throw ApiError.notFound('Category');
      setFields.categoryId = category._id;
    }

    const isPublished = existing.status === 'published';

    if (input.document !== undefined) {
      const assetIds = collectAssetIds(input.document);
      const fontFamilies = collectFontFamilies(input.document);
      setFields.draftDocument = input.document;
      setFields.draftAssetIds = assetIds;
      setFields.draftFontFamilies = fontFamilies;
      setFields.draftRevision = (existing.draftRevision ?? existing.revision ?? 0) + 1;

      if (isPublished) {
        const draftHash = hashDesignDocument(input.document);
        const pubHash =
          existing.publishedDocumentHash ?? hashDesignDocument(existing.document);
        setFields.hasUnpublishedChanges = draftHash !== pubHash;
        if (!existing.publishedDocumentHash) {
          setFields.publishedDocumentHash = pubHash;
        }
      } else {
        setFields.document = input.document;
        setFields.assetIds = assetIds;
        setFields.fontFamilies = fontFamilies;
        setFields.hasUnpublishedChanges = false;
      }
    }

    const filter: Record<string, unknown> = { _id: id };
    if (input.expectedRevision !== undefined) {
      filter.$or =
        input.expectedRevision === 0
          ? [{ revision: 0 }, { revision: { $exists: false } }]
          : [{ revision: input.expectedRevision }];
    }

    let updated = await TemplateModel.findOneAndUpdate(
      filter,
      {
        ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
        $inc: { revision: 1 },
      },
      { new: true },
    ).exec();

    if (!updated) {
      const latest = await TemplateModel.findById(id).exec();
      if (!latest) throw ApiError.notFound('Template');
      throw ApiError.conflict(
        'This template was updated in another session. Reload the latest version before saving.',
        { serverRevision: latest.revision ?? 0, updatedAt: latest.updatedAt },
      );
    }

    let thumbnailSynced = true;
    if (input.thumbnail) {
      const savedRevision = updated.revision ?? 0;
      try {
        const asset = await assetsService.uploadDataUrl(
          adminId,
          input.thumbnail,
          `tpl-${updated.id}-draft-r${savedRevision}`,
          {
            actorRole: 'admin',
            templateId: updated.id,
          },
        );
        const thumbnailUrl =
          asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;
        const thumbSet: Record<string, unknown> = {
          draftThumbnailAssetId: asset.id,
          draftThumbnailUrl: thumbnailUrl,
          draftThumbnailRevision: savedRevision,
        };
        if (!isPublished) {
          thumbSet.thumbnailAssetId = asset.id;
          thumbSet.thumbnailUrl = thumbnailUrl;
          thumbSet.thumbnailRevision = savedRevision;
        }
        const withThumb = await TemplateModel.findOneAndUpdate(
          { _id: id, revision: savedRevision },
          { $set: thumbSet },
          { new: true },
        ).exec();
        if (withThumb) {
          updated = withThumb;
        }
      } catch (err) {
        thumbnailSynced = false;
        logger.warn({ err, templateId: id, savedRevision }, 'Thumbnail generation skipped after durable draft save');
      }
    }

    const serialized = serializeTemplateJson(updated, { userId: adminId, role: 'admin' });
    return {
      ...serialized,
      documentType: 'template' as const,
      savedAt:
        updated.updatedAt instanceof Date
          ? updated.updatedAt.toISOString()
          : new Date().toISOString(),
      thumbnailSynced,
    };
  }

  async syncThumbnail(adminId: string, id: string, input: SyncTemplateThumbnailInput) {
    const existing = await TemplateModel.findById(id).exec();
    if (!existing) throw ApiError.notFound('Template');
    const currentRevision = existing.revision ?? 0;
    if (currentRevision !== input.revision) {
      throw ApiError.conflict(
        'Cannot attach thumbnail to an outdated template revision.',
        { serverRevision: currentRevision, updatedAt: existing.updatedAt },
      );
    }

    const asset = await assetsService.uploadDataUrl(
      adminId,
      input.thumbnail,
      `tpl-${existing.id}-draft-r${input.revision}`,
      {
        actorRole: 'admin',
        templateId: existing.id,
      },
    );
    const thumbnailUrl =
      asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;

    const isPublished = existing.status === 'published';
    const thumbSet: Record<string, unknown> = {
      draftThumbnailAssetId: asset.id,
      draftThumbnailUrl: thumbnailUrl,
      draftThumbnailRevision: input.revision,
    };
    if (!isPublished) {
      thumbSet.thumbnailAssetId = asset.id;
      thumbSet.thumbnailUrl = thumbnailUrl;
      thumbSet.thumbnailRevision = input.revision;
    }

    const updated = await TemplateModel.findOneAndUpdate(
      {
        _id: id,
        revision: input.revision,
        $or: [
          { draftThumbnailRevision: { $exists: false } },
          { draftThumbnailRevision: { $lte: input.revision } },
        ],
      },
      { $set: thumbSet },
      { new: true },
    ).exec();

    if (!updated) {
      const latest = await TemplateModel.findById(id).exec();
      throw ApiError.conflict(
        'Template revision changed while syncing thumbnail.',
        { serverRevision: latest?.revision ?? 0, updatedAt: latest?.updatedAt },
      );
    }

    return {
      ...serializeTemplateJson(updated, { userId: adminId, role: 'admin' }),
      documentType: 'template' as const,
      savedAt:
        updated.updatedAt instanceof Date
          ? updated.updatedAt.toISOString()
          : new Date().toISOString(),
      thumbnailSynced: true,
    };
  }

  private async verifyDocumentAssetsExist(document: DesignDocument): Promise<string[]> {
    const assetIds = collectAssetIds(document);
    if (assetIds.length === 0) return [];

    const assets = await AssetModel.find({ _id: { $in: assetIds } }).exec();
    const assetMap = new Map(assets.map((a) => [a.id, a]));
    const storage = getStorage();

    for (const assetId of assetIds) {
      const asset = assetMap.get(assetId);
      if (!asset) {
        throw ApiError.badRequest(
          `Cannot publish template: referenced asset "${assetId}" no longer exists.`,
        );
      }
      if (asset.gridFsFileId) {
        const file = await storage.findFileById(asset.gridFsFileId);
        if (!file) {
          throw ApiError.badRequest(
            `Cannot publish template: GridFS file for asset "${asset.originalName}" is missing.`,
          );
        }
      }
    }

    return assetIds;
  }

  async publishNewVersion(
    adminId: string,
    id: string,
    input: PublishTemplateInput = {},
    restoreMeta?: {
      restoredFromVersionId: string;
      restoredFromVersionNumber: number;
      document: DesignDocument;
      thumbnailAssetId?: string;
      thumbnailUrl?: string;
    },
  ) {
    if (input.idempotencyKey) {
      const existingVersion = await TemplateVersionModel.findOne({
        templateId: id,
        idempotencyKey: input.idempotencyKey,
      }).exec();
      if (existingVersion) {
        const tpl = await TemplateModel.findById(id).exec();
        if (!tpl) throw ApiError.notFound('Template');
        return {
          template: serializeTemplateJson(tpl, { userId: adminId, role: 'admin' }),
          version: serializeVersionJson(existingVersion, { userId: adminId, role: 'admin' }),
          propagatedProjectsCount: 0,
        };
      }
    }

    const lockId = randomUUID();
    const locked = await TemplateModel.findOneAndUpdate(
      {
        _id: id,
        $or: [{ publishLockId: { $exists: false } }, { publishLockId: null }],
      },
      { $set: { publishLockId: lockId } },
      { new: true },
    ).exec();

    if (!locked) {
      const exists = await TemplateModel.findById(id).exec();
      if (!exists) throw ApiError.notFound('Template');
      throw ApiError.conflict(
        'Another publish operation is already in progress for this template. Please wait and retry.',
      );
    }

    try {
      const template = locked;
      const draftDoc = structuredClone(
        restoreMeta?.document ?? template.draftDocument ?? template.document,
      );

      if (!draftDoc?.pages?.length) {
        throw ApiError.badRequest('Cannot publish an empty template');
      }
      const parsedDoc = designDocumentSchema.safeParse(draftDoc);
      if (!parsedDoc.success) {
        throw ApiError.badRequest('Cannot publish template: design document is invalid.');
      }

      if (
        input.expectedDraftRevision !== undefined &&
        (template.draftRevision ?? template.revision ?? 0) !== input.expectedDraftRevision
      ) {
        throw ApiError.conflict(
          'Template draft changed before publish could complete. Save and retry.',
          { serverRevision: template.revision ?? 0 },
        );
      }

      const assetIds = await this.verifyDocumentAssetsExist(draftDoc);
      const fontFamilies = collectFontFamilies(draftDoc);

      const latestVersionDoc = await TemplateVersionModel.findOne({ templateId: template._id })
        .sort({ versionNumber: -1 })
        .select('versionNumber')
        .exec();
      const nextVersionNumber = Math.max(
        (template.publishedVersionNumber ?? 0) + 1,
        (latestVersionDoc?.versionNumber ?? 0) + 1,
      );

      let thumbnailAssetId =
        restoreMeta?.thumbnailAssetId ??
        template.draftThumbnailAssetId ??
        template.thumbnailAssetId;
      let thumbnailUrl =
        restoreMeta?.thumbnailUrl ?? template.draftThumbnailUrl ?? template.thumbnailUrl;

      if (input.thumbnail) {
        const asset = await assetsService.uploadDataUrl(
          adminId,
          input.thumbnail,
          `tpl-${template.id}-v${nextVersionNumber}`,
          {
            actorRole: 'admin',
            templateId: template.id,
          },
        );
        thumbnailAssetId = asset.id;
        thumbnailUrl = asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;
      }

      const now = new Date();
      const documentHash = hashDesignDocument(draftDoc);
      const sourceDraftRevision = template.draftRevision ?? template.revision ?? 0;

      const version = await TemplateVersionModel.create({
        templateId: template._id,
        versionNumber: nextVersionNumber,
        document: draftDoc,
        assetIds,
        fontFamilies,
        thumbnailAssetId,
        thumbnailUrl,
        publishedBy: adminId,
        publishedAt: now,
        documentHash,
        status: 'published',
        sourceDraftRevision,
        ...(restoreMeta
          ? {
              restoredFromVersionId: restoreMeta.restoredFromVersionId,
              restoredFromVersionNumber: restoreMeta.restoredFromVersionNumber,
            }
          : {}),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });

      await TemplateVersionModel.updateMany(
        { templateId: template._id, _id: { $ne: version._id }, status: 'published' },
        { $set: { status: 'superseded' } },
      ).exec();

      const updatedTemplate = await TemplateModel.findOneAndUpdate(
        { _id: id, publishLockId: lockId },
        {
          $set: {
            status: 'published',
            document: draftDoc,
            draftDocument: draftDoc,
            assetIds,
            fontFamilies,
            draftAssetIds: assetIds,
            draftFontFamilies: fontFamilies,
            thumbnailAssetId,
            thumbnailUrl,
            thumbnailRevision: template.revision ?? 0,
            draftThumbnailAssetId: thumbnailAssetId,
            draftThumbnailUrl: thumbnailUrl,
            draftThumbnailRevision: template.revision ?? 0,
            publishedVersionId: version._id,
            publishedVersionNumber: version.versionNumber,
            publishedRevision: sourceDraftRevision,
            publishedDocumentHash: documentHash,
            hasUnpublishedChanges: false,
            publishedAt: now,
            lastPublishedBy: adminId,
          },
          $unset: { publishLockId: 1 },
        },
        { new: true },
      ).exec();

      if (!updatedTemplate) {
        throw ApiError.conflict('Template publish lock was interrupted');
      }

      const propagationResult = await ProjectModel.updateMany(
        {
          templateId: template._id,
          isUserCustomized: false,
          isDetachedFromTemplate: false,
          hasUserSavedChanges: false,
          sourceTemplateVersionId: { $exists: true, $ne: null },
        },
        {
          $set: {
            sourceTemplateVersionId: version._id,
            sourceTemplateVersionNumber: version.versionNumber,
            sourceTemplateRevision: sourceDraftRevision,
            document: structuredClone(draftDoc),
            thumbnailAssetId,
            thumbnailUrl,
            lastTemplateSyncAt: now,
          },
          $inc: { revision: 1 },
        },
      ).exec();

      await activityService.log(adminId, 'admin', 'template.publish_version', 'template', id, {
        title: updatedTemplate.title,
        versionNumber: version.versionNumber,
        versionId: version.id,
        propagatedProjectsCount: propagationResult.modifiedCount,
      });

      return {
        template: serializeTemplateJson(updatedTemplate, { userId: adminId, role: 'admin' }),
        version: serializeVersionJson(version, { userId: adminId, role: 'admin' }),
        propagatedProjectsCount: propagationResult.modifiedCount ?? 0,
      };
    } finally {
      await TemplateModel.updateOne(
        { _id: id, publishLockId: lockId },
        { $unset: { publishLockId: 1 } },
      ).exec().catch(() => undefined);
    }
  }

  async ensurePublishedVersion(template: TemplateDocument): Promise<TemplateVersionDocument | null> {
    if (template.status !== 'published') return null;
    if (template.publishedVersionId) {
      const existing = await TemplateVersionModel.findById(template.publishedVersionId).exec();
      if (existing) return existing;
    }

    const existingV1 = await TemplateVersionModel.findOne({ templateId: template._id })
      .sort({ versionNumber: -1 })
      .exec();
    if (existingV1) {
      await TemplateModel.updateOne(
        { _id: template._id, publishedVersionId: { $exists: false } },
        {
          $set: {
            publishedVersionId: existingV1._id,
            publishedVersionNumber: existingV1.versionNumber,
            publishedDocumentHash: existingV1.documentHash,
          },
        },
      ).exec();
      return existingV1;
    }

    const doc = structuredClone(template.document);
    const hash = hashDesignDocument(doc);
    let createdVersion: TemplateVersionDocument;
    try {
      createdVersion = await TemplateVersionModel.create({
        templateId: template._id,
        versionNumber: 1,
        document: doc,
        assetIds: template.assetIds ?? collectAssetIds(doc),
        fontFamilies: template.fontFamilies ?? collectFontFamilies(doc),
        thumbnailAssetId: template.thumbnailAssetId,
        thumbnailUrl: template.thumbnailUrl,
        publishedBy: template.lastPublishedBy ?? template.createdBy,
        publishedAt: template.publishedAt ?? template.updatedAt ?? new Date(),
        documentHash: hash,
        status: 'published',
        sourceDraftRevision: template.revision ?? 0,
      });
    } catch (err) {
      if ((err as { code?: number })?.code === 11000) {
        const raced = await TemplateVersionModel.findOne({ templateId: template._id })
          .sort({ versionNumber: -1 })
          .exec();
        if (raced) return raced;
      }
      throw err;
    }

    await TemplateModel.updateOne(
      { _id: template._id },
      {
        $set: {
          publishedVersionId: createdVersion._id,
          publishedVersionNumber: createdVersion.versionNumber,
          publishedRevision: template.revision ?? 0,
          publishedDocumentHash: hash,
          draftDocument: template.draftDocument ?? structuredClone(doc),
          draftRevision: template.draftRevision ?? template.revision ?? 0,
        },
      },
    ).exec();

    return createdVersion;
  }

  async setStatus(adminId: string, id: string, status: TemplateStatus) {
    const template = await TemplateModel.findById(id).exec();
    if (!template) throw ApiError.notFound('Template');

    if (status === 'published') {
      const result = await this.publishNewVersion(adminId, id, {});
      return result.template;
    }

    if (template.status !== status && !VALID_TRANSITIONS[template.status].includes(status)) {
      throw ApiError.badRequest(`Cannot move a ${template.status} template to ${status}`);
    }

    template.status = status;
    await template.save();
    await activityService.log(adminId, 'admin', `template.${status}`, 'template', id, {
      title: template.title,
    });
    return serializeTemplateJson(template, { userId: adminId, role: 'admin' });
  }

  async listVersions(adminId: string, templateId: string) {
    const template = await TemplateModel.findById(templateId).exec();
    if (!template) throw ApiError.notFound('Template');

    const versions = await TemplateVersionModel.find({ templateId })
      .sort({ versionNumber: -1 })
      .populate('publishedBy', 'name email')
      .select('-document')
      .exec();

    return versions.map((v) => serializeVersionJson(v, { userId: adminId, role: 'admin' }));
  }

  async getVersion(adminId: string, templateId: string, versionId: string) {
    const version = await TemplateVersionModel.findOne({ _id: versionId, templateId })
      .populate('publishedBy', 'name email')
      .exec();
    if (!version) throw ApiError.notFound('Template version');
    return serializeVersionJson(version, { userId: adminId, role: 'admin' });
  }

  async rollbackToVersion(adminId: string, templateId: string, versionId: string) {
    const target = await TemplateVersionModel.findOne({ _id: versionId, templateId }).exec();
    if (!target) throw ApiError.notFound('Template version');

    const result = await this.publishNewVersion(
      adminId,
      templateId,
      {},
      {
        restoredFromVersionId: target.id,
        restoredFromVersionNumber: target.versionNumber,
        document: structuredClone(target.document),
        thumbnailAssetId: target.thumbnailAssetId,
        thumbnailUrl: target.thumbnailUrl,
      },
    );

    await activityService.log(adminId, 'admin', 'template.rollback_version', 'template', templateId, {
      restoredFromVersionNumber: target.versionNumber,
      newVersionNumber: result.version.versionNumber,
    });

    return result;
  }

  async getPublishedVersionInfo(id: string) {
    const template = await TemplateModel.findById(id).exec();
    if (!template || template.status !== 'published') throw ApiError.notFound('Template');
    const version = await this.ensurePublishedVersion(template);
    const thumbId = version?.thumbnailAssetId ?? template.thumbnailAssetId;
    const thumbnailUrl = thumbId
      ? getStorage().publicAssetUrl(thumbId, { variant: 'thumbnail' })
      : (version?.thumbnailUrl ?? template.thumbnailUrl);
    return {
      templateId: template.id,
      publishedVersionId: version?.id ?? (template.publishedVersionId ? String(template.publishedVersionId) : undefined),
      publishedVersionNumber: version?.versionNumber ?? template.publishedVersionNumber ?? 1,
      publishedAt: (version?.publishedAt ?? template.publishedAt ?? template.updatedAt).toISOString(),
      thumbnailUrl,
    };
  }

  async duplicate(adminId: string, id: string) {
    const source = await TemplateModel.findById(id).exec();
    if (!source) throw ApiError.notFound('Template');

    const docToCopy = structuredClone(source.draftDocument ?? source.document);
    const copy = await TemplateModel.create({
      title: `${source.title} (copy)`,
      slug: uniqueSlug(source.title),
      categoryId: source.categoryId,
      status: 'draft',
      width: source.width,
      height: source.height,
      unit: source.unit,
      orientation: source.orientation,
      document: docToCopy,
      draftDocument: structuredClone(docToCopy),
      draftRevision: 0,
      publishedVersionNumber: 0,
      hasUnpublishedChanges: false,
      thumbnailAssetId: source.draftThumbnailAssetId ?? source.thumbnailAssetId,
      thumbnailUrl: source.draftThumbnailUrl ?? source.thumbnailUrl,
      assetIds: [...(source.draftAssetIds ?? source.assetIds)],
      fontFamilies: [...(source.draftFontFamilies ?? source.fontFamilies)],
      tags: [...source.tags],
      createdBy: adminId,
    });
    await activityService.log(adminId, 'admin', 'template.duplicate', 'template', copy.id);
    return serializeTemplateJson(copy, { userId: adminId, role: 'admin' });
  }

  async remove(adminId: string, id: string) {
    const template = await TemplateModel.findById(id).exec();
    if (!template) throw ApiError.notFound('Template');
    if (template.status === 'published') {
      throw ApiError.conflict('Unpublish or archive this template before deleting it');
    }
    await template.deleteOne();
    await activityService.log(adminId, 'admin', 'template.delete', 'template', id);
  }

  async paginate(
    params: PageParams,
    filters: { status?: string; categoryId?: string; publishedOnly?: boolean },
    viewer?: TemplateViewer,
  ) {
    const filter: Record<string, unknown> = {};
    if (filters.publishedOnly) filter.status = 'published';
    else if (filters.status) filter.status = filters.status;
    if (filters.categoryId) filter.categoryId = filters.categoryId;
    if (params.search) {
      filter.$or = [
        { title: { $regex: params.search, $options: 'i' } },
        { tags: { $regex: params.search, $options: 'i' } },
      ];
    }

    const [items, total] = await Promise.all([
      TemplateModel.find(filter)
        .select('-document -draftDocument')
        .populate('categoryId', 'name slug width height unit orientation')
        .sort(params.sort)
        .skip(params.skip)
        .limit(params.limit)
        .exec(),
      TemplateModel.countDocuments(filter).exec(),
    ]);

    return {
      items: items.map((t) => {
        const json = serializeTemplateJson(t, viewer);
        const populated = json.categoryId as Record<string, unknown> | null;
        if (populated && typeof populated === 'object') {
          json.category = { ...populated, id: String(populated._id ?? populated.id) };
          delete (json.category as Record<string, unknown>)._id;
          json.categoryId = (json.category as Record<string, unknown>).id;
        }
        return json;
      }),
      total,
    };
  }

  async getById(id: string, publishedOnly = false): Promise<TemplateDocument> {
    const template = await TemplateModel.findById(id).exec();
    if (!template) throw ApiError.notFound('Template');
    if (publishedOnly && template.status !== 'published') throw ApiError.notFound('Template');
    if (publishedOnly) {
      await this.ensurePublishedVersion(template);
    }
    return template;
  }

  serialize(doc: TemplateDocument, viewer?: TemplateViewer): Record<string, unknown> {
    return serializeTemplateJson(doc, viewer);
  }
}

export const templatesService = new TemplatesService();
