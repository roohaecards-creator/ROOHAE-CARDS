/**
 * FILE PURPOSE:
 * Manages administrative master templates, dimension calculation, category binding,
 * asset and font dependency tracking, publishing lifecycle status state machine,
 * and template duplication.
 *
 * MAIN RESPONSIBILITY:
 * Enforces publishing state machine transitions (draft ↔ published → archived),
 * calculates canvas dimensions at 300 DPI, updates template document JSON, and indexes asset references.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/templates/templates.routes.ts (receives HTTP requests)
 * - apps/api/src/modules/templates/template.model.ts (MongoDB operations via Mongoose)
 * - apps/admin & apps/user (API consumers)
 */


import {
  collectAssetIds,
  collectFontFamilies,
  createEmptyDocument,
  toPixels,
  type CreateTemplateInput,
  type DesignDocument,
  type DesignObject,
  type DesignPage,
  type Role,
  type SyncTemplateThumbnailInput,
  type TemplateStatus,
  type UpdateTemplateInput,
} from '@roohae/shared';
import { ApiError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { uniqueSlug } from '../../lib/slug';
import { signMediaToken } from '../../lib/tokens';
import type { PageParams } from '../../lib/http';
import { TemplateModel, type TemplateDocument } from './template.model';
import { CategoryModel } from '../categories/category.model';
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
  json.revision = typeof json.revision === 'number' ? json.revision : 0;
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
  return json;
}

export class TemplatesService {
  async create(adminId: string, input: CreateTemplateInput) {
    const category = await CategoryModel.findById(input.categoryId).exec();
    if (!category) throw ApiError.notFound('Category');

    // Dimensions may be tweaked per-template, but the unit resolves to px at 300 DPI for print.
    const pxWidth = toPixels(input.width, input.unit);
    const pxHeight = toPixels(input.height, input.unit);

    const template = await TemplateModel.create({
      ...input,
      slug: uniqueSlug(input.title),
      document: createEmptyDocument(pxWidth, pxHeight),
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
    if (input.document !== undefined) {
      setFields.document = input.document;
      setFields.assetIds = collectAssetIds(input.document);
      setFields.fontFamilies = collectFontFamilies(input.document);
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

    // Generate and link thumbnail ONLY after the document revision is committed.
    // A thumbnail upload failure must NOT undo or fail the persisted document response.
    let thumbnailSynced = true;
    if (input.thumbnail) {
      const savedRevision = updated.revision ?? 0;
      try {
        const asset = await assetsService.uploadDataUrl(
          adminId,
          input.thumbnail,
          `tpl-${updated.id}-r${savedRevision}`,
          {
            actorRole: 'admin',
            templateId: updated.id,
          },
        );
        const thumbnailUrl =
          asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;
        const withThumb = await TemplateModel.findOneAndUpdate(
          { _id: id, revision: savedRevision },
          { $set: { thumbnailAssetId: asset.id, thumbnailUrl, thumbnailRevision: savedRevision } },
          { new: true },
        ).exec();
        if (withThumb) {
          updated = withThumb;
        }
      } catch (err) {
        thumbnailSynced = false;
        logger.warn({ err, templateId: id, savedRevision }, 'Thumbnail generation skipped after durable save');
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

  /** Attach a rendered thumbnail to an exact confirmed document revision. */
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
      `tpl-${existing.id}-r${input.revision}`,
      {
        actorRole: 'admin',
        templateId: existing.id,
      },
    );
    const thumbnailUrl =
      asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;

    const updated = await TemplateModel.findOneAndUpdate(
      {
        _id: id,
        revision: input.revision,
        $or: [
          { thumbnailRevision: { $exists: false } },
          { thumbnailRevision: { $lte: input.revision } },
        ],
      },
      { $set: { thumbnailAssetId: asset.id, thumbnailUrl, thumbnailRevision: input.revision } },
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

  async setStatus(adminId: string, id: string, status: TemplateStatus) {
    const template = await TemplateModel.findById(id).exec();
    if (!template) throw ApiError.notFound('Template');

    if (template.status !== status && !VALID_TRANSITIONS[template.status].includes(status)) {
      throw ApiError.badRequest(`Cannot move a ${template.status} template to ${status}`);
    }
    if (status === 'published') {
      const pageCount = template.document?.pages?.length ?? 0;
      if (pageCount === 0) throw ApiError.badRequest('Cannot publish an empty template');
      template.publishedAt = new Date();
    }
    template.status = status;
    await template.save();
    await activityService.log(adminId, 'admin', `template.${status}`, 'template', id, {
      title: template.title,
    });
    return serializeTemplateJson(template, { userId: adminId, role: 'admin' });
  }

  async duplicate(adminId: string, id: string) {
    const source = await TemplateModel.findById(id).exec();
    if (!source) throw ApiError.notFound('Template');

    const copy = await TemplateModel.create({
      title: `${source.title} (copy)`,
      slug: uniqueSlug(source.title),
      categoryId: source.categoryId,
      status: 'draft',
      width: source.width,
      height: source.height,
      unit: source.unit,
      orientation: source.orientation,
      document: structuredClone(source.document),
      thumbnailAssetId: source.thumbnailAssetId,
      thumbnailUrl: source.thumbnailUrl,
      assetIds: [...source.assetIds],
      fontFamilies: [...source.fontFamilies],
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

  /** Admin listing: all statuses. User listing: published only. */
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
        .select('-document') // list views never need the full document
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
    return template;
  }

  serialize(doc: TemplateDocument, viewer?: TemplateViewer): Record<string, unknown> {
    return serializeTemplateJson(doc, viewer);
  }
}

export const templatesService = new TemplatesService();
