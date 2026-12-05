/**
 * FILE PURPOSE:
 * Safe, idempotent repair script for Template and Project card thumbnail references.
 *
 * MAIN RESPONSIBILITY:
 * Scans Templates and Projects in MongoDB, verifies whether their `thumbnailAssetId`
 * and GridFS binary (`roohaeImages`) exist, reuses existing valid assets without creating
 * duplicates or modifying `document` JSON, and normalizes stale `thumbnailUrl` values
 * to the configured `API_BASE_URL`.
 */

import { connectDatabase, disconnectDatabase } from '../config/database';
import { AssetModel } from '../modules/assets/asset.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { getStorage } from '../storage';

async function repairCollection(
  kind: 'template' | 'project',
  records: Array<{ _id: unknown; title?: string; thumbnailAssetId?: unknown; thumbnailUrl?: string }>,
) {
  const storage = getStorage();
  let checked = 0;
  let repaired = 0;
  let missing = 0;

  for (const rec of records) {
    checked++;
    const id = String(rec._id);
    const assetId = rec.thumbnailAssetId ? String(rec.thumbnailAssetId) : '';
    if (!assetId) {
      missing++;
      continue;
    }

    const asset = await AssetModel.findById(assetId).lean().exec();
    if (!asset) {
      missing++;
      continue;
    }

    const thumbVariant = asset.variants?.find((v) => v.name === 'thumbnail');
    const targetFileId = thumbVariant?.gridFsFileId ?? asset.gridFsFileId;
    const targetKey = thumbVariant?.key ?? asset.key;

    const fileInfo = targetFileId
      ? await storage.findFileById(String(targetFileId))
      : await storage.findFileByKey(targetKey);

    if (!fileInfo) {
      missing++;
      continue;
    }

    const canonicalUrl = storage.publicAssetUrl(assetId, {
      variant: thumbVariant ? 'thumbnail' : undefined,
    });

    if (rec.thumbnailUrl !== canonicalUrl) {
      if (kind === 'template') {
        await TemplateModel.updateOne({ _id: rec._id }, { $set: { thumbnailUrl: canonicalUrl } }).exec();
      } else {
        await ProjectModel.updateOne({ _id: rec._id }, { $set: { thumbnailUrl: canonicalUrl } }).exec();
      }
      repaired++;
      // eslint-disable-next-line no-console
      console.log(`[repaired:${kind}] ${id} (${rec.title ?? 'untitled'}) -> ${canonicalUrl}`);
    }
  }

  return { kind, checked, repaired, missing };
}

async function run() {
  await connectDatabase();
  try {
    const templates = await TemplateModel.find({})
      .select('_id title thumbnailAssetId thumbnailUrl')
      .lean()
      .exec();
    const projects = await ProjectModel.find({})
      .select('_id title thumbnailAssetId thumbnailUrl')
      .lean()
      .exec();

    const tplSummary = await repairCollection('template', templates);
    const prjSummary = await repairCollection('project', projects);

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ ok: true, templates: tplSummary, projects: prjSummary }, null, 2));
  } finally {
    await disconnectDatabase();
  }
}

run().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exitCode = 1;
});
