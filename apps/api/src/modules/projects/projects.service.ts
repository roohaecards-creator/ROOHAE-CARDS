/**
 * FILE PURPOSE:
 * Core backend service enforcing customer design integrity and project lifecycle.
 *
 * MAIN RESPONSIBILITY:
 * Implements security assertions: users customize deep copies of published templates
 * and can never tamper with locked brand elements, add unauthorized objects, or violate placeholder rules.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/projects/projects.routes.ts (receives project save/create requests)
 * - apps/api/src/modules/projects/project.model.ts (persists customer projects in MongoDB)
 * - apps/user/src/components/ProjectEditor.tsx (frontend project editor)
 */


import {
  collectAssetIds,
  formatDefaultProjectTitle,
  type CreateProjectInput,
  type DesignDocument,
  type DesignObject,
  type RenameProjectInput,
  type SyncProjectThumbnailInput,
  type SyncTemplateVersionInput,
  type UpdateProjectInput,
} from '@roohae/shared';
import { ApiError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { hashDesignDocument } from '../../lib/document-hash';
import type { PageParams } from '../../lib/http';
import { signMediaToken } from '../../lib/tokens';
import { getStorage } from '../../storage';
import { ProjectModel, type ProjectDocument } from './project.model';
import { TemplateModel } from '../templates/template.model';
import { TemplateVersionModel } from '../templates/template-version.model';
import { templatesService } from '../templates/templates.service';
import { threeWayMergeDesignDocument } from '../templates/template-merge';
import { assetsService } from '../assets/assets.service';
import { activityService } from '../activity/activity.service';

function serializeProjectJson(doc: ProjectDocument, viewerUserId: string): Record<string, unknown> {
  const json = doc.toJSON() as Record<string, unknown>;
  json.revision = typeof json.revision === 'number' ? json.revision : 0;
  if (typeof json.thumbnailAssetId === 'string' && json.thumbnailAssetId) {
    const token = signMediaToken(viewerUserId, 'user', json.thumbnailAssetId);
    json.thumbnailUrl = getStorage().publicAssetUrl(json.thumbnailAssetId, {
      variant: 'thumbnail',
      token,
    });
  }
  return json;
}

export class ProjectsService {
  /**
   * The core product rule: users never create blank designs and never touch
   * the original template. A project is a deep copy of a PUBLISHED template's
   * document, owned by the user.
   */
  async createFromTemplate(userId: string, input: CreateProjectInput) {
    if (input.clientRequestId) {
      const existing = await ProjectModel.findOne({
        userId,
        clientRequestId: input.clientRequestId,
      }).exec();
      if (existing) return serializeProjectJson(existing, userId);
    }

    const template = await TemplateModel.findById(input.templateId).exec();
    if (!template || template.status !== 'published') throw ApiError.notFound('Template');

    const latestVersion = await templatesService.ensurePublishedVersion(template);
    const requestedVersion =
      input.document && input.sourceTemplateVersionId
        ? await TemplateVersionModel.findOne({
            _id: input.sourceTemplateVersionId,
            templateId: template._id,
            status: { $in: ['published', 'superseded'] },
          }).exec()
        : null;
    const publishedVersion = requestedVersion ?? latestVersion;
    const baseDocument = publishedVersion?.document ?? template.document;
    const baseHash = publishedVersion?.documentHash ?? hashDesignDocument(baseDocument);

    // First manual Save from a draft session may carry a customized document —
    // it must pass the exact same rules as a project update.
    let document = structuredClone(baseDocument);
    let isCustomized = false;
    if (input.document) {
      this.assertObjectSetUnchanged(baseDocument, input.document);
      this.assertLockedObjectsUnchanged(baseDocument, input.document);
      await this.assertPlaceholderRulesRespected(userId, baseDocument, input.document);
      await this.assertForeignAssetsOwned(userId, baseDocument, input.document);
      document = this.preserveLockedObjects(baseDocument, input.document);
      isCustomized = hashDesignDocument(document) !== baseHash;
    }

    let thumbnailAssetId = publishedVersion?.thumbnailAssetId ?? template.thumbnailAssetId;
    let thumbnailUrl = publishedVersion?.thumbnailUrl ?? template.thumbnailUrl;
    if (input.thumbnail) {
      const asset = await assetsService.uploadDataUrl(userId, input.thumbnail, 'prj-new', {
        actorRole: 'user',
      });
      thumbnailAssetId = asset.id;
      thumbnailUrl = asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;
    }

    const now = new Date();
    let project: ProjectDocument;
    try {
      project = await ProjectModel.create({
        title: input.title?.trim() || formatDefaultProjectTitle(template.title),
        userId,
        templateId: template._id,
        sourceTemplateId: template._id,
        sourceTemplateVersionId: publishedVersion?._id,
        sourceTemplateVersionNumber:
          publishedVersion?.versionNumber ?? template.publishedVersionNumber ?? 1,
        sourceTemplateRevision:
          publishedVersion?.sourceDraftRevision ?? template.publishedRevision ?? template.revision ?? 0,
        isUserCustomized: isCustomized,
        isDetachedFromTemplate: isCustomized,
        hasUserSavedChanges: isCustomized,
        userRevision: isCustomized ? 1 : 0,
        ...(isCustomized ? { lastUserModifiedAt: now } : {}),
        lastTemplateSyncAt: now,
        clientRequestId: input.clientRequestId,
        width: template.width,
        height: template.height,
        unit: template.unit,
        document,
        thumbnailAssetId,
        thumbnailUrl,
        lastEditedAt: now,
      });
    } catch (err) {
      if (input.clientRequestId && (err as { code?: number })?.code === 11000) {
        const existing = await ProjectModel.findOne({
          userId,
          clientRequestId: input.clientRequestId,
        }).exec();
        if (existing) return serializeProjectJson(existing, userId);
      }
      throw err;
    }

    if (input.thumbnail && thumbnailAssetId) {
      await assetsService.findByIdOrThrow(thumbnailAssetId).then(async (assetDoc) => {
        assetDoc.projectId = project._id as never;
        await assetDoc.save();
        if (assetDoc.gridFsFileId) {
          await getStorage().updateMetadata(assetDoc.gridFsFileId, { projectId: project.id });
        }
      }).catch(() => undefined);
    }

    await TemplateModel.updateOne({ _id: template._id }, { $inc: { usageCount: 1 } }).exec();
    await activityService.log(userId, 'user', 'project.create', 'project', project.id, {
      templateId: template.id,
    });
    return serializeProjectJson(project, userId);
  }

  /**
   * Autosave endpoint. Server-side enforcement of admin locks: objects marked
   * `editable: false` in the source template must arrive byte-identical —
   * a tampered client cannot modify locked content.
   */
  async update(userId: string, id: string, input: UpdateProjectInput) {
    if (input.thumbnail !== undefined && input.document === undefined) {
      throw ApiError.badRequest('Thumbnail updates must include the matching design document');
    }

    const project = await this.getOwnedRaw(userId, id);
    const currentRevision = project.revision ?? 0;

    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw ApiError.conflict(
        'This project was updated in another session. Reload the latest version before saving.',
        { serverRevision: currentRevision, updatedAt: project.updatedAt },
      );
    }

    const setFields: Record<string, unknown> = {};
    const incFields: Record<string, number> = { revision: 1 };
    let markedCustomized =
      project.isUserCustomized === undefined ? true : Boolean(project.isUserCustomized);

    if (input.document !== undefined) {
      const sourceVersion = project.sourceTemplateVersionId
        ? await TemplateVersionModel.findById(project.sourceTemplateVersionId).exec()
        : null;
      const template =
        sourceVersion || project.document
          ? null
          : await TemplateModel.findById(project.templateId).exec();

      // Validate against the immutable origin TemplateVersion snapshot (or project.document for legacy)
      // so Admin draft or newer template versions never break an existing user's saved project.
      const validationBaseDoc = sourceVersion?.document ?? project.document ?? template?.document;

      let nextDoc = input.document;
      if (validationBaseDoc) {
        this.assertObjectSetUnchanged(validationBaseDoc, input.document);
        this.assertLockedObjectsUnchanged(validationBaseDoc, input.document);
        await this.assertPlaceholderRulesRespected(userId, validationBaseDoc, input.document);
        await this.assertForeignAssetsOwned(userId, validationBaseDoc, input.document);
        nextDoc = this.preserveLockedObjects(validationBaseDoc, input.document);
      }

      const baselineHash =
        sourceVersion?.documentHash ?? hashDesignDocument(project.document);
      const incomingHash = hashDesignDocument(nextDoc);
      if (incomingHash !== baselineHash) {
        markedCustomized = true;
      }

      setFields.document = nextDoc;
      setFields.lastEditedAt = new Date();
    }
    if (input.title !== undefined) {
      setFields.title = input.title;
      if (input.title !== project.title) {
        markedCustomized = true;
      }
    }

    if (markedCustomized) {
      setFields.isUserCustomized = true;
      setFields.isDetachedFromTemplate = true;
      setFields.hasUserSavedChanges = true;
      setFields.lastUserModifiedAt = new Date();
      incFields.userRevision = 1;
    }

    const filter: Record<string, unknown> = { _id: id, userId };
    if (input.expectedRevision !== undefined) {
      filter.$or =
        input.expectedRevision === 0
          ? [{ revision: 0 }, { revision: { $exists: false } }]
          : [{ revision: input.expectedRevision }];
    }

    let updated = await ProjectModel.findOneAndUpdate(
      filter,
      {
        ...(Object.keys(setFields).length > 0 ? { $set: setFields } : {}),
        $inc: incFields,
      },
      { new: true },
    ).exec();

    if (!updated) {
      const latest = await ProjectModel.findOne({ _id: id, userId }).exec();
      if (!latest) throw ApiError.notFound('Project');
      throw ApiError.conflict(
        'This project was updated in another session. Reload the latest version before saving.',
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
          userId,
          input.thumbnail,
          `prj-${updated.id}-r${savedRevision}`,
          {
            actorRole: 'user',
            projectId: updated.id,
          },
        );
        const thumbnailUrl =
          asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;
        const withThumb = await ProjectModel.findOneAndUpdate(
          { _id: id, userId, revision: savedRevision },
          { $set: { thumbnailAssetId: asset.id, thumbnailUrl, thumbnailRevision: savedRevision } },
          { new: true },
        ).exec();
        if (withThumb) {
          updated = withThumb;
        }
      } catch (err) {
        thumbnailSynced = false;
        logger.warn({ err, projectId: id, savedRevision }, 'Project thumbnail generation skipped after durable save');
      }
    }

    const serialized = serializeProjectJson(updated, userId);
    return {
      ...serialized,
      documentType: 'project' as const,
      savedAt:
        updated.updatedAt instanceof Date
          ? updated.updatedAt.toISOString()
          : new Date().toISOString(),
      thumbnailSynced,
    };
  }

  /** Attach a rendered thumbnail to an exact confirmed project revision. */
  async syncThumbnail(userId: string, id: string, input: SyncProjectThumbnailInput) {
    const project = await this.getOwned(userId, id);
    const currentRevision = project.revision ?? 0;
    if (currentRevision !== input.revision) {
      throw ApiError.conflict(
        'Cannot attach thumbnail to an outdated project revision.',
        { serverRevision: currentRevision, updatedAt: project.updatedAt },
      );
    }

    const asset = await assetsService.uploadDataUrl(
      userId,
      input.thumbnail,
      `prj-${project.id}-r${input.revision}`,
      {
        actorRole: 'user',
        projectId: project.id,
      },
    );
    const thumbnailUrl =
      asset.variants.find((v) => v.name === 'thumbnail')?.url ?? asset.url;

    const updated = await ProjectModel.findOneAndUpdate(
      {
        _id: id,
        userId,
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
      const latest = await this.getOwned(userId, id);
      throw ApiError.conflict(
        'Project revision changed while syncing thumbnail.',
        { serverRevision: latest.revision ?? 0, updatedAt: latest.updatedAt },
      );
    }

    return {
      ...serializeProjectJson(updated, userId),
      documentType: 'project' as const,
      savedAt:
        updated.updatedAt instanceof Date
          ? updated.updatedAt.toISOString()
          : new Date().toISOString(),
      thumbnailSynced: true,
    };
  }

  /**
   * Any assetId in the incoming document that did not come from the source
   * template must be either the user's own replacement upload or a global
   * library asset. Other users' uploads and system files are rejected.
   */
  private async assertForeignAssetsOwned(
    userId: string,
    templateDoc: DesignDocument,
    incoming: DesignDocument,
  ): Promise<void> {
    const templateAssets = new Set(collectAssetIds(templateDoc));
    const foreign = collectAssetIds(incoming).filter((id) => !templateAssets.has(id));
    if (foreign.length === 0) return;
    const { assetsService } = await import('../assets/assets.service');
    if (!(await assetsService.usableByUser(userId, foreign))) {
      throw ApiError.forbidden('This design references images you do not have access to');
    }
  }

  /**
   * Users customize — they never author. The incoming document must contain
   * exactly the template's pages and object ids: no objects created, none
   * deleted, no pages added or removed. Enforced server-side so a tampered
   * client cannot bypass the customization-only editor.
   */
  private assertObjectSetUnchanged(source: DesignDocument, incoming: DesignDocument): void {
    if (incoming.pages.length !== source.pages.length) {
      throw ApiError.forbidden('Pages cannot be added or removed from this design');
    }
    for (let i = 0; i < source.pages.length; i++) {
      const sourceIds = source.pages[i]!.objects.map((o) => o.id).sort();
      const incomingIds = incoming.pages[i]!.objects.map((o) => o.id).sort();
      if (
        sourceIds.length !== incomingIds.length ||
        sourceIds.some((id, idx) => id !== incomingIds[idx])
      ) {
        throw ApiError.forbidden('Elements cannot be added to or removed from this design');
      }
    }
  }

  /** Permission fields users must never change on ANY object. */
  private static readonly PERMISSION_FIELDS = [
    'editable',
    'locked',
    'placeholderName',
    'allowedAssetIds',
    'allowCustomUpload',
    'accept',
    'maxSizeMB',
  ] as const;

  /**
   * Enforces the editable-image placeholder contract against the TEMPLATE
   * (the authority — never the client's copy):
   *  1. Permission fields are immutable — users cannot grant themselves
   *     rights (e.g. flip allowCustomUpload or extend allowedAssetIds).
   *  2. A changed image assetId must be in that placeholder's admin-curated
   *     allowedAssetIds, or be the user's OWN upload when allowCustomUpload
   *     is enabled (undefined = enabled, for pre-feature documents).
   */
  private async assertPlaceholderRulesRespected(
    userId: string,
    source: DesignDocument,
    incoming: DesignDocument,
  ): Promise<void> {
    const sourceById = new Map<string, DesignObject>();
    for (const page of source.pages) {
      for (const obj of page.objects) sourceById.set(obj.id, obj);
    }

    const customUploadIds: string[] = [];

    for (const page of incoming.pages) {
      for (const obj of page.objects) {
        const tpl = sourceById.get(obj.id);
        if (!tpl) continue; // unknown ids already rejected by assertObjectSetUnchanged

        for (const field of ProjectsService.PERMISSION_FIELDS) {
          if (JSON.stringify(obj[field] ?? null) !== JSON.stringify(tpl[field] ?? null)) {
            throw ApiError.forbidden('Placeholder permissions cannot be modified');
          }
        }

        const changedAsset =
          obj.assetId !== undefined && tpl.assetId !== undefined && obj.assetId !== tpl.assetId;
        if (!changedAsset) continue;

        if (!tpl.editable) {
          throw ApiError.forbidden('Locked images cannot be replaced');
        }
        const gallery = Array.isArray(tpl.allowedAssetIds) ? tpl.allowedAssetIds : [];
        if (gallery.includes(obj.assetId!)) continue; // admin-approved option

        if (tpl.allowCustomUpload === false) {
          throw ApiError.forbidden(
            'This image only accepts the predefined replacement options',
          );
        }
        customUploadIds.push(obj.assetId!);
      }
    }

    if (customUploadIds.length) {
      const { assetsService } = await import('../assets/assets.service');
      if (!(await assetsService.usableByUser(userId, customUploadIds))) {
        throw ApiError.forbidden('This design references images you do not have access to');
      }
    }
  }

  private static readonly RUNTIME_ONLY_OBJECT_KEYS = new Set([
    'src',
    'crossOrigin',
    'version',
    'objectCaching',
    'dirty',
    'selectable',
    'evented',
    'hasControls',
    'hasBorders',
    'transparentCorners',
    'cornerColor',
    'cornerStrokeColor',
    'borderColor',
    'cornerSize',
    'padding',
    'cornerStyle',
    'borderScaleFactor',
  ]);

  private static normalizeComparableValue(val: unknown, key?: string): unknown {
    if (val === undefined || val === null) return null;
    if (key === 'styles') {
      if (Array.isArray(val) && val.length === 0) return null;
      if (typeof val === 'object' && Object.keys(val as Record<string, unknown>).length === 0) {
        return null;
      }
    }
    if (typeof val === 'number') {
      return Number.isFinite(val) ? Math.round(val * 1e4) / 1e4 : val;
    }
    if (Array.isArray(val)) {
      return val.map((item) => ProjectsService.normalizeComparableValue(item));
    }
    if (typeof val === 'object') {
      const entries = Object.entries(val as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, ProjectsService.normalizeComparableValue(v, k)] as const);
      return Object.fromEntries(entries);
    }
    return val;
  }

  private static diffLockedObject(locked: DesignObject, incoming: DesignObject): string[] {
    const lockedRec = locked as unknown as Record<string, unknown>;
    const incomingRec = incoming as unknown as Record<string, unknown>;
    const allKeys = new Set([...Object.keys(lockedRec), ...Object.keys(incomingRec)]);
    const changed: string[] = [];

    for (const key of allKeys) {
      if (ProjectsService.RUNTIME_ONLY_OBJECT_KEYS.has(key)) continue;
      const left = ProjectsService.normalizeComparableValue(lockedRec[key], key);
      const right = ProjectsService.normalizeComparableValue(incomingRec[key], key);
      if (JSON.stringify(left) !== JSON.stringify(right)) {
        changed.push(key);
      }
    }
    return changed;
  }

  private preserveLockedObjects(source: DesignDocument, incoming: DesignDocument): DesignDocument {
    const lockedById = new Map<string, DesignObject>();
    for (const page of source.pages) {
      for (const obj of page.objects) {
        if (!obj.editable) lockedById.set(obj.id, obj);
      }
    }
    if (lockedById.size === 0) return incoming;

    return {
      ...incoming,
      pages: incoming.pages.map((page) => ({
        ...page,
        objects: page.objects.map((obj) => {
          const locked = lockedById.get(obj.id);
          return locked ? structuredClone(locked) : obj;
        }),
      })),
    };
  }

  private assertLockedObjectsUnchanged(source: DesignDocument, incoming: DesignDocument): void {
    const lockedById = new Map<string, DesignObject>();
    for (const page of source.pages) {
      for (const obj of page.objects) {
        if (!obj.editable) lockedById.set(obj.id, obj);
      }
    }
    if (lockedById.size === 0) return;

    const seen = new Set<string>();
    for (const page of incoming.pages) {
      for (const obj of page.objects) {
        const locked = lockedById.get(obj.id);
        if (!locked) continue;
        seen.add(obj.id);
        const changedProps = ProjectsService.diffLockedObject(locked, obj);
        if (changedProps.length > 0) {
          const label = locked.name ? `"${locked.name}"` : locked.id;
          throw ApiError.forbidden(
            `This design contains locked elements that cannot be modified (${label}: ${changedProps.join(', ')})`,
          );
        }
      }
    }
    // Locked objects may not be deleted either (page deletions delete their objects,
    // but the template's page set is fixed for users — page count must match).
    if (seen.size !== lockedById.size || incoming.pages.length !== source.pages.length) {
      throw ApiError.forbidden('Locked elements cannot be removed from this design');
    }
  }

  async paginate(userId: string, params: PageParams) {
    const filter: Record<string, unknown> = { userId };
    if (params.search) filter.title = { $regex: params.search, $options: 'i' };
    const [items, total] = await Promise.all([
      ProjectModel.find(filter)
        .select('-document')
        .sort(params.sort)
        .skip(params.skip)
        .limit(params.limit)
        .exec(),
      ProjectModel.countDocuments(filter).exec(),
    ]);
    return { items: items.map((p) => serializeProjectJson(p, userId)), total };
  }

  async getOwnedRaw(userId: string, id: string): Promise<ProjectDocument> {
    const project = await ProjectModel.findById(id).exec();
    if (!project || String(project.userId) !== userId) throw ApiError.notFound('Project');
    return project;
  }

  /**
   * Loads a user-owned project. If the project is explicitly verified as
   * untouched (`isUserCustomized === false`, `isDetachedFromTemplate === false`,
   * `hasUserSavedChanges === false`) and a newer published template version exists,
   * automatically synchronizes it before returning (Case D).
   */
  async getOwned(userId: string, id: string): Promise<ProjectDocument> {
    const project = await this.getOwnedRaw(userId, id);
    if (
      project.isUserCustomized === false &&
      project.isDetachedFromTemplate === false &&
      project.hasUserSavedChanges === false &&
      project.sourceTemplateVersionId
    ) {
      const template = await TemplateModel.findById(project.templateId).exec();
      if (
        template &&
        template.status === 'published' &&
        template.publishedVersionId &&
        String(template.publishedVersionId) !== String(project.sourceTemplateVersionId)
      ) {
        const latestVersion = await TemplateVersionModel.findById(
          template.publishedVersionId,
        ).exec();
        if (latestVersion) {
          const synced = await ProjectModel.findOneAndUpdate(
            {
              _id: project._id,
              userId,
              isUserCustomized: false,
              isDetachedFromTemplate: false,
              hasUserSavedChanges: false,
            },
            {
              $set: {
                sourceTemplateVersionId: latestVersion._id,
                sourceTemplateVersionNumber: latestVersion.versionNumber,
                sourceTemplateRevision: latestVersion.sourceDraftRevision,
                document: structuredClone(latestVersion.document),
                thumbnailAssetId: latestVersion.thumbnailAssetId,
                thumbnailUrl: latestVersion.thumbnailUrl,
                lastTemplateSyncAt: new Date(),
              },
              $inc: { revision: 1 },
            },
            { new: true },
          ).exec();
          if (synced) return synced;
        }
      }
    }
    return project;
  }

  async getSyncStatus(userId: string, id: string) {
    const project = await this.getOwnedRaw(userId, id);
    const template = await TemplateModel.findById(project.templateId).exec();
    const latestVersionId = template?.publishedVersionId
      ? String(template.publishedVersionId)
      : undefined;
    const sourceVersionId = project.sourceTemplateVersionId
      ? String(project.sourceTemplateVersionId)
      : undefined;

    const isLegacy = project.isUserCustomized === undefined || !sourceVersionId;
    const isCustomized = project.isUserCustomized !== false;
    const state: 'untouched' | 'customized' | 'legacy' = isLegacy
      ? 'legacy'
      : isCustomized
        ? 'customized'
        : 'untouched';

    const hasNewerTemplateVersion = Boolean(
      template &&
        template.status === 'published' &&
        latestVersionId &&
        sourceVersionId &&
        latestVersionId !== sourceVersionId,
    );

    const latestThumbnailAssetId = template?.thumbnailAssetId;
    const latestThumbnailUrl = latestThumbnailAssetId
      ? getStorage().publicAssetUrl(latestThumbnailAssetId, { variant: 'thumbnail' })
      : template?.thumbnailUrl;

    return {
      state,
      projectId: project.id,
      projectRevision: project.revision ?? 0,
      templateId: String(project.templateId),
      isUserCustomized: isCustomized,
      isDetachedFromTemplate: project.isDetachedFromTemplate !== false,
      hasUserSavedChanges: project.hasUserSavedChanges !== false,
      sourceTemplateVersionId: sourceVersionId,
      sourceTemplateVersionNumber: project.sourceTemplateVersionNumber ?? 0,
      latestPublishedVersionId: latestVersionId,
      latestPublishedVersionNumber: template?.publishedVersionNumber ?? 0,
      latestPublishedAt: template?.publishedAt?.toISOString(),
      latestThumbnailUrl,
      hasNewerTemplateVersion,
      canAutoSync: state === 'untouched' && hasNewerTemplateVersion,
    };
  }

  async rename(userId: string, id: string, input: RenameProjectInput) {
    const project = await this.getOwnedRaw(userId, id);
    const currentRevision = project.revision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw ApiError.conflict(
        'This project was updated in another session. Reload the latest version before renaming.',
        { serverRevision: currentRevision, updatedAt: project.updatedAt },
      );
    }

    const nextTitle = input.title.trim();
    const filter: Record<string, unknown> = { _id: id, userId };
    if (input.expectedRevision !== undefined) {
      filter.$or =
        input.expectedRevision === 0
          ? [{ revision: 0 }, { revision: { $exists: false } }]
          : [{ revision: input.expectedRevision }];
    }

    const now = new Date();
    const updated = await ProjectModel.findOneAndUpdate(
      filter,
      {
        $set: {
          title: nextTitle,
          isUserCustomized: true,
          isDetachedFromTemplate: true,
          hasUserSavedChanges: true,
          lastUserModifiedAt: now,
          lastEditedAt: now,
        },
        $inc: { revision: 1, userRevision: 1 },
      },
      { new: true },
    ).exec();

    if (!updated) {
      const latest = await this.getOwnedRaw(userId, id);
      throw ApiError.conflict(
        'This project was updated in another session. Reload the latest version before renaming.',
        { serverRevision: latest.revision ?? 0, updatedAt: latest.updatedAt },
      );
    }

    await activityService.log(userId, 'user', 'project.rename', 'project', id, {
      title: nextTitle,
    });
    return serializeProjectJson(updated, userId);
  }

  async syncToLatestVersion(userId: string, id: string, input: SyncTemplateVersionInput = {}) {
    const project = await this.getOwnedRaw(userId, id);
    const template = await TemplateModel.findById(project.templateId).exec();
    if (!template || template.status !== 'published') {
      throw ApiError.notFound('Published template');
    }
    const latestVersion = await templatesService.ensurePublishedVersion(template);
    if (!latestVersion) throw ApiError.notFound('Published template version');

    // Server-authoritative eligibility check: never overwrite customized or legacy projects.
    const isEligible =
      project.isUserCustomized === false &&
      project.isDetachedFromTemplate === false &&
      project.hasUserSavedChanges === false &&
      Boolean(project.sourceTemplateVersionId);

    if (!isEligible) {
      throw ApiError.conflict(
        'Customized or legacy user projects cannot be automatically overwritten by template updates.',
      );
    }

    // Idempotency: if already pointing to the latest published version, return cleanly.
    if (String(project.sourceTemplateVersionId) === String(latestVersion._id)) {
      return serializeProjectJson(project, userId);
    }

    const currentRevision = project.revision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw ApiError.conflict('Project revision changed while synchronizing template version.', {
        serverRevision: currentRevision,
      });
    }
    if (
      input.expectedSourceVersionId &&
      String(project.sourceTemplateVersionId) !== input.expectedSourceVersionId
    ) {
      throw ApiError.conflict('Project template version pointer changed during synchronization.');
    }

    const requiredAssetIds = collectAssetIds(latestVersion.document);
    if (requiredAssetIds.length > 0) {
      const { AssetModel } = await import('../assets/asset.model');
      const count = await AssetModel.countDocuments({ _id: { $in: requiredAssetIds } }).exec();
      if (count !== requiredAssetIds.length) {
        throw ApiError.badRequest(
          'Cannot synchronize template update because one or more template assets are missing.',
        );
      }
    }

    const updated = await ProjectModel.findOneAndUpdate(
      {
        _id: id,
        userId,
        isUserCustomized: false,
        isDetachedFromTemplate: false,
        hasUserSavedChanges: false,
        $or: [{ revision: currentRevision }, { revision: { $exists: false } }],
      },
      {
        $set: {
          sourceTemplateVersionId: latestVersion._id,
          sourceTemplateVersionNumber: latestVersion.versionNumber,
          sourceTemplateRevision: latestVersion.sourceDraftRevision,
          document: structuredClone(latestVersion.document),
          thumbnailAssetId: latestVersion.thumbnailAssetId,
          thumbnailUrl: latestVersion.thumbnailUrl,
          lastTemplateSyncAt: new Date(),
        },
        $inc: { revision: 1 },
      },
      { new: true },
    ).exec();

    if (!updated) {
      throw ApiError.conflict(
        'Project state changed before template synchronization could complete.',
      );
    }
    return serializeProjectJson(updated, userId);
  }

  async previewTemplateMerge(userId: string, id: string) {
    const project = await this.getOwnedRaw(userId, id);
    const template = await TemplateModel.findById(project.templateId).exec();
    if (!template || template.status !== 'published') {
      throw ApiError.notFound('Published template');
    }
    const latestVersion = await templatesService.ensurePublishedVersion(template);
    if (!latestVersion) throw ApiError.notFound('Published template version');

    const baseVersion = project.sourceTemplateVersionId
      ? await TemplateVersionModel.findById(project.sourceTemplateVersionId).exec()
      : null;
    if (!baseVersion) {
      throw ApiError.conflict(
        'Original template snapshot is unavailable for this legacy project; your personal design will remain untouched.',
      );
    }

    const merged = threeWayMergeDesignDocument(
      baseVersion.document,
      latestVersion.document,
      project.document,
    );

    return {
      projectId: project.id,
      projectRevision: project.revision ?? 0,
      sourceTemplateVersionId: String(project.sourceTemplateVersionId),
      sourceTemplateVersionNumber: project.sourceTemplateVersionNumber ?? baseVersion.versionNumber,
      latestPublishedVersionId: latestVersion.id,
      latestPublishedVersionNumber: latestVersion.versionNumber,
      changed: merged.changed,
      summary: merged.summary,
    };
  }

  async applyTemplateMerge(userId: string, id: string, input: SyncTemplateVersionInput = {}) {
    const project = await this.getOwnedRaw(userId, id);
    const template = await TemplateModel.findById(project.templateId).exec();
    if (!template || template.status !== 'published') {
      throw ApiError.notFound('Published template');
    }
    const latestVersion = await templatesService.ensurePublishedVersion(template);
    if (!latestVersion) throw ApiError.notFound('Published template version');

    if (String(project.sourceTemplateVersionId ?? '') === String(latestVersion._id)) {
      return {
        project: serializeProjectJson(project, userId),
        summary: {
          addedObjects: 0,
          removedObjects: 0,
          updatedObjects: 0,
          preservedCustomizations: 0,
          addedPages: 0,
          removedPages: 0,
        },
      };
    }

    const baseVersion = project.sourceTemplateVersionId
      ? await TemplateVersionModel.findById(project.sourceTemplateVersionId).exec()
      : null;
    if (!baseVersion) {
      throw ApiError.conflict(
        'Original template snapshot is unavailable for this legacy project; your personal design will remain untouched.',
      );
    }

    const currentRevision = project.revision ?? 0;
    if (input.expectedRevision !== undefined && currentRevision !== input.expectedRevision) {
      throw ApiError.conflict('Project revision changed while merging template updates.', {
        serverRevision: currentRevision,
      });
    }

    const merged = threeWayMergeDesignDocument(
      baseVersion.document,
      latestVersion.document,
      project.document,
    );

    const requiredAssetIds = collectAssetIds(merged.document);
    if (requiredAssetIds.length > 0) {
      const { AssetModel } = await import('../assets/asset.model');
      const count = await AssetModel.countDocuments({ _id: { $in: requiredAssetIds } }).exec();
      if (count !== requiredAssetIds.length) {
        throw ApiError.badRequest(
          'Cannot apply template merge because one or more referenced assets are missing.',
        );
      }
    }

    const updated = await ProjectModel.findOneAndUpdate(
      {
        _id: id,
        userId,
        $or: [{ revision: currentRevision }, { revision: { $exists: false } }],
      },
      {
        $set: {
          sourceTemplateVersionId: latestVersion._id,
          sourceTemplateVersionNumber: latestVersion.versionNumber,
          sourceTemplateRevision: latestVersion.sourceDraftRevision,
          document: merged.document,
          lastTemplateSyncAt: new Date(),
        },
        $inc: { revision: 1 },
      },
      { new: true },
    ).exec();

    if (!updated) {
      throw ApiError.conflict('Project changed before template merge could complete.');
    }

    return {
      project: serializeProjectJson(updated, userId),
      summary: merged.summary,
    };
  }

  serialize(doc: ProjectDocument, userId: string): Record<string, unknown> {
    return serializeProjectJson(doc, userId);
  }

  async remove(userId: string, id: string): Promise<void> {
    const project = await this.getOwned(userId, id);
    await project.deleteOne();
    await activityService.log(userId, 'user', 'project.delete', 'project', id);
  }
}

export const projectsService = new ProjectsService();
