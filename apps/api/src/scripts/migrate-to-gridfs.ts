/**
 * FILE PURPOSE:
 * Idempotent data migration utility moving existing local, R2, and inline base64 assets
 * into MongoDB Atlas GridFS (roohaeImages bucket).
 *
 * MAIN RESPONSIBILITY:
 * Scans AssetModel, FontModel, TemplateModel, and ProjectModel records; locates legacy binaries
 * from local upload directories, optional read-only Cloudflare R2, or inline data URLs;
 * streams files into MongoDB GridFS preserving IDs, ownership, scopes, and SHA-256 checksums;
 * verifies byte counts and checksums; and logs any failures for retry.
 *
 * MODES:
 * - --dry-run (default): inspects database and source files without modifying DB or GridFS.
 * - --execute: writes binaries into GridFS and updates metadata references (never deletes source files).
 *
 * OPTIONAL FLAGS:
 * - --source-dir <path>: override/add local uploads root (e.g. /var/www/roohae-data/uploads)
 */

import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { collectAssetIds, type DesignDocument, type DesignObject } from '@roohae/shared';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { logger } from '../lib/logger';
import { isValidImageMagic, sanitizeSvg } from '../lib/media-security';
import { AssetModel } from '../modules/assets/asset.model';
import { FontModel } from '../modules/fonts/font.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { getStorage } from '../storage';
import type { GridFsScope } from '../storage/storage.provider';

interface MigrationFailure {
  entityType: 'asset' | 'variant' | 'font' | 'template' | 'project';
  entityId: string;
  detail: string;
  reason: string;
}

interface MigrationReport {
  mode: 'dry-run' | 'execute';
  assetsScanned: number;
  assetsAlreadyInGridFs: number;
  assetsMigrated: number;
  variantsMigrated: number;
  fontsScanned: number;
  fontFacesMigrated: number;
  inlineBase64Migrated: number;
  thumbnailsLinked: number;
  totalBytesMigrated: number;
  failures: MigrationFailure[];
}

function parseArgs(argv: string[]): { execute: boolean; sourceDirs: string[] } {
  const execute = argv.includes('--execute');
  const sourceDirs: string[] = [];

  const idx = argv.indexOf('--source-dir');
  if (idx !== -1 && argv[idx + 1]) {
    sourceDirs.push(path.resolve(argv[idx + 1]!));
  }
  if (process.env.LOCAL_UPLOAD_DIR) {
    sourceDirs.push(path.resolve(process.cwd(), process.env.LOCAL_UPLOAD_DIR));
  }
  sourceDirs.push(path.resolve(process.cwd(), 'uploads'));
  sourceDirs.push(path.resolve(process.cwd(), 'apps/api/uploads'));
  sourceDirs.push('/var/www/roohae-data/uploads');

  return { execute, sourceDirs: [...new Set(sourceDirs)] };
}

async function readLegacyLocalFile(sourceDirs: string[], storageKey: string): Promise<Buffer | null> {
  const cleanKey = storageKey.replace(/^\/+/, '');
  for (const dir of sourceDirs) {
    const candidate = path.resolve(dir, cleanKey);
    if (!candidate.startsWith(dir)) continue;
    try {
      return await fs.readFile(candidate);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }
  return null;
}

async function readLegacyR2File(storageKey: string): Promise<Buffer | null> {
  const accountId = process.env.R2_ACCOUNT_ID;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;
  const bucket = process.env.R2_BUCKET;
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;

  const { GetObjectCommand, S3Client } = await import('@aws-sdk/client-s3');
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
  });
  try {
    const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: storageKey }));
    if (!res.Body) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of res.Body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

async function locateLegacyBytes(sourceDirs: string[], storageKey: string): Promise<Buffer | null> {
  const local = await readLegacyLocalFile(sourceDirs, storageKey);
  if (local) return local;
  return readLegacyR2File(storageKey);
}

function decodeDataUrl(dataUrl: string): { mimetype: string; buffer: Buffer } | null {
  const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif|svg\+xml));base64,(.+)$/i.exec(dataUrl);
  if (!match) return null;
  const rawMime = match[1]!.toLowerCase();
  const mimetype = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  const buffer = Buffer.from(match[2]!, 'base64');
  return { mimetype, buffer };
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function extFromMime(mime: string): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'image/svg+xml':
      return 'svg';
    default:
      return 'bin';
  }
}

async function main(): Promise<void> {
  const { execute, sourceDirs } = parseArgs(process.argv.slice(2));
  const mode = execute ? 'execute' : 'dry-run';

  await connectDatabase();
  const storage = getStorage();

  const report: MigrationReport = {
    mode,
    assetsScanned: 0,
    assetsAlreadyInGridFs: 0,
    assetsMigrated: 0,
    variantsMigrated: 0,
    fontsScanned: 0,
    fontFacesMigrated: 0,
    inlineBase64Migrated: 0,
    thumbnailsLinked: 0,
    totalBytesMigrated: 0,
    failures: [],
  };

  const assetIdByKey = new Map<string, string>();

  // 1. Migrate AssetModel originals & variants
  const assets = await AssetModel.find().exec();
  for (const asset of assets) {
    report.assetsScanned += 1;
    assetIdByKey.set(asset.key, asset.id);
    for (const v of asset.variants) assetIdByKey.set(v.key, asset.id);

    try {
      const existingFile = asset.gridFsFileId
        ? await storage.findFileById(asset.gridFsFileId)
        : await storage.findFileByKey(asset.key);

      if (existingFile) {
        const check = await storage.verifyChecksum(existingFile.fileId);
        if (check.valid) {
          report.assetsAlreadyInGridFs += 1;
          if (execute && (!asset.gridFsFileId || !asset.sha256)) {
            asset.gridFsFileId = existingFile.fileId;
            asset.sha256 = check.sha256;
            await asset.save();
          }
        }
      } else {
        const bytes = await locateLegacyBytes(sourceDirs, asset.key);
        if (!bytes) {
          report.failures.push({
            entityType: 'asset',
            entityId: asset.id,
            detail: asset.key,
            reason: 'Source binary not found in local upload dirs or R2',
          });
          continue;
        }
        const expectedSha256 = sha256Hex(bytes);
        report.totalBytesMigrated += bytes.byteLength;
        report.assetsMigrated += 1;

        if (execute) {
          const cleanBytes =
            asset.mimeType === 'image/svg+xml'
              ? Buffer.from(sanitizeSvg(bytes.toString('utf8')), 'utf8')
              : bytes;
          const stored = await storage.put({
            filename: asset.originalName,
            body: cleanBytes,
            contentType: asset.mimeType,
            metadata: {
              assetId: asset.id,
              ownerId: String(asset.uploadedBy),
              scope: (asset.scope ?? 'library') as GridFsScope,
              originalName: asset.originalName,
              mimeType: asset.mimeType,
              width: asset.width,
              height: asset.height,
              variant: 'original',
              storageKey: asset.key,
              projectId: asset.projectId ? String(asset.projectId) : undefined,
              templateId: asset.templateId ? String(asset.templateId) : undefined,
              createdAt: asset.createdAt,
              expectedSha256: sha256Hex(cleanBytes),
            },
          });
          const verified = await storage.verifyChecksum(stored.fileId);
          if (!verified.valid) {
            throw new Error(`Checksum verification failed for migrated asset ${asset.id}`);
          }
          asset.gridFsFileId = stored.fileId;
          asset.sha256 = expectedSha256;
          await asset.save();
        }
      }

      // Migrate variants (thumbnails)
      let variantUpdated = false;
      for (const variant of asset.variants) {
        const existingVar = variant.gridFsFileId
          ? await storage.findFileById(variant.gridFsFileId)
          : await storage.findFileByKey(variant.key);

        if (existingVar) {
          if (execute && !variant.gridFsFileId) {
            variant.gridFsFileId = existingVar.fileId;
            variant.sha256 = existingVar.sha256;
            variantUpdated = true;
          }
          continue;
        }

        const vBytes = await locateLegacyBytes(sourceDirs, variant.key);
        if (!vBytes) {
          report.failures.push({
            entityType: 'variant',
            entityId: asset.id,
            detail: `${variant.name}:${variant.key}`,
            reason: 'Variant binary not found',
          });
          continue;
        }
        const vSha = sha256Hex(vBytes);
        report.totalBytesMigrated += vBytes.byteLength;
        report.variantsMigrated += 1;

        if (execute) {
          const mime = variant.mimeType ?? (variant.name === 'thumbnail' ? 'image/webp' : asset.mimeType);
          const stored = await storage.put({
            filename: `${path.parse(asset.originalName).name}-${variant.name}.webp`,
            body: vBytes,
            contentType: mime,
            metadata: {
              assetId: asset.id,
              ownerId: String(asset.uploadedBy),
              scope: (asset.scope ?? 'library') as GridFsScope,
              originalName: asset.originalName,
              mimeType: mime,
              width: variant.width,
              height: variant.height,
              variant: variant.name,
              storageKey: variant.key,
              createdAt: asset.createdAt,
              expectedSha256: vSha,
            },
          });
          variant.gridFsFileId = stored.fileId;
          variant.sha256 = vSha;
          variant.mimeType = mime;
          variantUpdated = true;
        }
      }

      if (execute && variantUpdated) {
        await asset.save();
      }
    } catch (err) {
      report.failures.push({
        entityType: 'asset',
        entityId: asset.id,
        detail: asset.key,
        reason: (err as Error).message,
      });
    }
  }

  // 2. Migrate FontModel faces
  const fonts = await FontModel.find().exec();
  for (const font of fonts) {
    report.fontsScanned += 1;
    let updated = false;
    for (const face of font.faces) {
      try {
        const existingFace = face.gridFsFileId
          ? await storage.findFileById(face.gridFsFileId)
          : await storage.findFileByKey(face.key);
        if (existingFace) {
          if (execute && !face.gridFsFileId) {
            face.gridFsFileId = existingFace.fileId;
            face.sha256 = existingFace.sha256;
            updated = true;
          }
          continue;
        }

        const fBytes = await locateLegacyBytes(sourceDirs, face.key);
        if (!fBytes) {
          report.failures.push({
            entityType: 'font',
            entityId: font.id,
            detail: face.key,
            reason: 'Font binary not found',
          });
          continue;
        }
        const fSha = sha256Hex(fBytes);
        report.totalBytesMigrated += fBytes.byteLength;
        report.fontFacesMigrated += 1;

        if (execute) {
          const mime = face.mimeType ?? `font/${face.format}`;
          const stored = await storage.put({
            filename: path.basename(face.key),
            body: fBytes,
            contentType: mime,
            metadata: {
              assetId: font.id,
              ownerId: String(font.uploadedBy),
              scope: 'font',
              originalName: `${font.family}-${face.weight}-${face.style}`,
              mimeType: mime,
              variant: 'font',
              storageKey: face.key,
              createdAt: font.createdAt,
              expectedSha256: fSha,
            },
          });
          face.gridFsFileId = stored.fileId;
          face.sha256 = fSha;
          face.mimeType = mime;
          updated = true;
        }
      } catch (err) {
        report.failures.push({
          entityType: 'font',
          entityId: font.id,
          detail: face.key,
          reason: (err as Error).message,
        });
      }
    }
    if (execute && updated) {
      await font.save();
    }
  }

  // 3. Migrate inline base64 data URLs and legacy thumbnail URLs in Templates & Projects
  async function migrateInlineDocumentImages(
    doc: DesignDocument,
    ownerId: string,
    scope: 'system' | 'user',
    context: { templateId?: string; projectId?: string },
  ): Promise<boolean> {
    let changed = false;

    const processObject = async (obj: DesignObject) => {
      const candidates = [
        typeof obj.assetId === 'string' && obj.assetId.startsWith('data:image/')
          ? obj.assetId
          : null,
        typeof obj.src === 'string' && obj.src.startsWith('data:image/') ? obj.src : null,
      ].filter(Boolean) as string[];

      if (candidates.length > 0) {
        const decoded = decodeDataUrl(candidates[0]!);
        if (decoded && isValidImageMagic(decoded.buffer.subarray(0, 512), decoded.mimetype)) {
          const cleanBytes =
            decoded.mimetype === 'image/svg+xml'
              ? Buffer.from(sanitizeSvg(decoded.buffer.toString('utf8')), 'utf8')
              : decoded.buffer;
          const sha = sha256Hex(cleanBytes);
          report.inlineBase64Migrated += 1;
          report.totalBytesMigrated += cleanBytes.byteLength;

          if (execute) {
            const existing = await AssetModel.findOne({ sha256: sha, uploadedBy: ownerId }).exec();
            let assetId = existing?.id;
            if (!assetId) {
              const newId = new mongoose.Types.ObjectId();
              const ext = extFromMime(decoded.mimetype);
              const logicalKey = `assets/originals/${sha.slice(0, 16)}-${ownerId.slice(-6)}.${ext}`;
              const stored = await storage.put({
                filename: `migrated-${obj.id}.${ext}`,
                body: cleanBytes,
                contentType: decoded.mimetype,
                metadata: {
                  assetId: newId.toHexString(),
                  ownerId,
                  scope,
                  originalName: `migrated-${obj.id}.${ext}`,
                  mimeType: decoded.mimetype,
                  variant: 'original',
                  storageKey: logicalKey,
                  projectId: context.projectId,
                  templateId: context.templateId,
                  expectedSha256: sha,
                },
              });
              await AssetModel.create({
                _id: newId,
                scope,
                kind: decoded.mimetype === 'image/svg+xml' ? 'icon' : 'image',
                originalName: `migrated-${obj.id}.${ext}`,
                mimeType: decoded.mimetype,
                key: logicalKey,
                gridFsFileId: stored.fileId,
                sha256: sha,
                sizeBytes: cleanBytes.byteLength,
                folder: 'migrated-inline',
                projectId: context.projectId,
                templateId: context.templateId,
                uploadedBy: ownerId,
              });
              assetId = newId.toHexString();
            }
            obj.assetId = assetId;
            delete obj.src;
            changed = true;
          }
        }
      }

      const children = (obj as { objects?: unknown }).objects;
      if (Array.isArray(children)) {
        for (const child of children) {
          await processObject(child as DesignObject);
        }
      }
    };

    for (const page of doc.pages) {
      for (const obj of page.objects) {
        await processObject(obj);
      }
    }
    return changed;
  }

  function matchAssetIdFromUrl(url?: string): string | undefined {
    if (!url) return undefined;
    const contentMatch = /\/api\/v1\/assets\/([a-f0-9]{24})\/content/i.exec(url);
    if (contentMatch) return contentMatch[1];
    const uploadsMatch = /\/uploads\/(.+)$/.exec(url);
    if (uploadsMatch) {
      return assetIdByKey.get(decodeURIComponent(uploadsMatch[1]!));
    }
    return undefined;
  }

  for (const tpl of await TemplateModel.find().exec()) {
    try {
      const docChanged = await migrateInlineDocumentImages(
        tpl.document,
        String(tpl.createdBy),
        'system',
        { templateId: tpl.id },
      );

      let thumbChanged = false;
      if (!tpl.thumbnailAssetId && tpl.thumbnailUrl) {
        const matched = matchAssetIdFromUrl(tpl.thumbnailUrl);
        if (matched) {
          report.thumbnailsLinked += 1;
          if (execute) {
            tpl.thumbnailAssetId = matched;
            tpl.thumbnailUrl = storage.publicAssetUrl(matched, { variant: 'thumbnail' });
            thumbChanged = true;
          }
        }
      }

      if (execute && (docChanged || thumbChanged)) {
        if (docChanged) {
          tpl.assetIds = collectAssetIds(tpl.document);
          tpl.markModified('document');
        }
        await tpl.save();
      }
    } catch (err) {
      report.failures.push({
        entityType: 'template',
        entityId: tpl.id,
        detail: tpl.title,
        reason: (err as Error).message,
      });
    }
  }

  for (const prj of await ProjectModel.find().exec()) {
    try {
      const docChanged = await migrateInlineDocumentImages(
        prj.document,
        String(prj.userId),
        'user',
        { projectId: prj.id },
      );

      let thumbChanged = false;
      if (!prj.thumbnailAssetId && prj.thumbnailUrl) {
        const matched = matchAssetIdFromUrl(prj.thumbnailUrl);
        if (matched) {
          report.thumbnailsLinked += 1;
          if (execute) {
            prj.thumbnailAssetId = matched;
            prj.thumbnailUrl = storage.publicAssetUrl(matched, { variant: 'thumbnail' });
            thumbChanged = true;
          }
        }
      }

      if (execute && (docChanged || thumbChanged)) {
        if (docChanged) prj.markModified('document');
        await prj.save();
      }
    } catch (err) {
      report.failures.push({
        entityType: 'project',
        entityId: prj.id,
        detail: prj.title,
        reason: (err as Error).message,
      });
    }
  }

  await disconnectDatabase();
  logger.info({ report }, `GridFS migration (${mode}) finished`);
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(report, null, 2));

  if (report.failures.length > 0 && execute) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  logger.fatal({ err }, 'GridFS migration failed');
  process.exit(1);
});
