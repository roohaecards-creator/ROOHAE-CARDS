import { collectAssetIds, collectFontFamilies } from '@roohae/shared';
import { hashDesignDocument } from '../../lib/document-hash';
import { ProjectModel } from '../projects/project.model';
import { TemplateModel } from './template.model';
import { TemplateVersionModel } from './template-version.model';

export interface VersionMigrationReport {
  mode: 'dry-run' | 'execute';
  templatesScanned: number;
  templatesInitializedDraft: number;
  publishedVersionsCreated: number;
  templatesAlreadyVersioned: number;
  projectsScanned: number;
  legacyProjectsProtected: number;
  projectsAlreadyTracked: number;
  errors: Array<{ entity: 'template' | 'project'; id: string; message: string }>;
}

export async function runTemplateVersionMigration(options: {
  dryRun?: boolean;
} = {}): Promise<VersionMigrationReport> {
  const dryRun = options.dryRun ?? true;
  const report: VersionMigrationReport = {
    mode: dryRun ? 'dry-run' : 'execute',
    templatesScanned: 0,
    templatesInitializedDraft: 0,
    publishedVersionsCreated: 0,
    templatesAlreadyVersioned: 0,
    projectsScanned: 0,
    legacyProjectsProtected: 0,
    projectsAlreadyTracked: 0,
    errors: [],
  };

  const templates = await TemplateModel.find({}).exec();
  report.templatesScanned = templates.length;

  for (const template of templates) {
    try {
      const needsDraftInit = template.draftDocument === undefined;
      const needsVersion = template.status === 'published' && !template.publishedVersionId;

      if (!needsDraftInit && !needsVersion) {
        report.templatesAlreadyVersioned += 1;
        continue;
      }

      if (needsDraftInit) {
        report.templatesInitializedDraft += 1;
      }

      if (needsVersion) {
        report.publishedVersionsCreated += 1;
      }

      if (dryRun) continue;

      const doc = structuredClone(template.document);
      const docHash = hashDesignDocument(doc);
      const updateSet: Record<string, unknown> = {};

      if (needsDraftInit) {
        updateSet.draftDocument = structuredClone(doc);
        updateSet.draftRevision = template.draftRevision ?? template.revision ?? 0;
        updateSet.draftAssetIds = template.assetIds ?? collectAssetIds(doc);
        updateSet.draftFontFamilies = template.fontFamilies ?? collectFontFamilies(doc);
        updateSet.draftThumbnailAssetId = template.thumbnailAssetId;
        updateSet.draftThumbnailUrl = template.thumbnailUrl;
        updateSet.hasUnpublishedChanges = false;
      }

      if (needsVersion) {
        let version = await TemplateVersionModel.findOne({ templateId: template._id })
          .sort({ versionNumber: -1 })
          .exec();

        if (!version) {
          version = await TemplateVersionModel.create({
            templateId: template._id,
            versionNumber: 1,
            document: doc,
            assetIds: template.assetIds ?? collectAssetIds(doc),
            fontFamilies: template.fontFamilies ?? collectFontFamilies(doc),
            thumbnailAssetId: template.thumbnailAssetId,
            thumbnailUrl: template.thumbnailUrl,
            publishedBy: template.lastPublishedBy ?? template.createdBy,
            publishedAt: template.publishedAt ?? template.updatedAt ?? new Date(),
            documentHash: docHash,
            status: 'published',
            sourceDraftRevision: template.revision ?? 0,
          });
        }

        updateSet.publishedVersionId = version._id;
        updateSet.publishedVersionNumber = version.versionNumber;
        updateSet.publishedRevision = template.revision ?? 0;
        updateSet.publishedDocumentHash = version.documentHash;
        updateSet.hasUnpublishedChanges = false;
      }

      if (Object.keys(updateSet).length > 0) {
        await TemplateModel.updateOne({ _id: template._id }, { $set: updateSet }).exec();
      }
    } catch (err) {
      report.errors.push({
        entity: 'template',
        id: template.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const projects = await ProjectModel.find({}).select(
    '_id templateId sourceTemplateId isUserCustomized isDetachedFromTemplate hasUserSavedChanges userRevision revision lastEditedAt',
  ).exec();
  report.projectsScanned = projects.length;

  for (const project of projects) {
    try {
      const hasTracking =
        project.isUserCustomized !== undefined &&
        project.isDetachedFromTemplate !== undefined &&
        project.hasUserSavedChanges !== undefined;

      if (hasTracking) {
        report.projectsAlreadyTracked += 1;
        continue;
      }

      // Ambiguous legacy projects MUST be protected from automatic template overwrites.
      report.legacyProjectsProtected += 1;
      if (dryRun) continue;

      await ProjectModel.updateOne(
        {
          _id: project._id,
          isUserCustomized: { $exists: false },
        },
        {
          $set: {
            sourceTemplateId: project.sourceTemplateId ?? project.templateId,
            isUserCustomized: true,
            isDetachedFromTemplate: true,
            hasUserSavedChanges: true,
            userRevision: project.userRevision ?? project.revision ?? 1,
            lastUserModifiedAt: project.lastEditedAt ?? new Date(),
          },
        },
      ).exec();
    } catch (err) {
      report.errors.push({
        entity: 'project',
        id: project.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return report;
}
