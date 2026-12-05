/**
 * FILE PURPOSE:
 * Font domain service managing typography GridFS storage, font face parsing, and metadata.
 *
 * MAIN RESPONSIBILITY:
 * Handles streamed font uploads into MongoDB GridFS (roohaeImages), weight/style heuristics,
 * SHA-256 tracking, font face merging, content streaming URL generation, and admin controls.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/fonts/font.model.ts (FontModel MongoDB documents)
 * - apps/api/src/storage/index.ts (MongoGridFSStorageProvider)
 * - packages/editor-sdk/src/fonts.ts (Editor font face loading)
 * - apps/api/src/modules/activity/activity.service.ts (Admin audit logs)
 */

import path from 'node:path';
import mongoose from 'mongoose';
import type { Font } from '@roohae/shared';
import { getStorage } from '../../storage';
import { ApiError } from '../../lib/errors';
import type { StreamedGridFsFile } from '../../middlewares/upload.middleware';
import { FontModel, type FontDocument, type FontFaceDoc } from './font.model';
import { activityService } from '../activity/activity.service';

const FORMAT_BY_EXT: Record<string, FontFaceDoc['format']> = {
  '.otf': 'opentype',
  '.ttf': 'truetype',
  '.woff': 'woff',
  '.woff2': 'woff2',
};

const MIME_BY_FORMAT: Record<FontFaceDoc['format'], string> = {
  opentype: 'font/otf',
  truetype: 'font/ttf',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

/** Infer weight/style from filenames like "Inter-BoldItalic.woff2". */
function inferFace(filename: string): { weight: number; style: 'normal' | 'italic' } {
  const lower = filename.toLowerCase();
  const style: 'normal' | 'italic' = /italic|oblique/.test(lower) ? 'italic' : 'normal';
  const weights: [RegExp, number][] = [
    [/thin|hairline/, 100],
    [/extra-?light|ultra-?light/, 200],
    [/light/, 300],
    [/medium/, 500],
    [/semi-?bold|demi-?bold/, 600],
    [/extra-?bold|ultra-?bold/, 800],
    [/black|heavy/, 900],
    [/bold/, 700],
  ];
  for (const [re, weight] of weights) {
    if (re.test(lower)) return { weight, style };
  }
  return { weight: 400, style };
}

function serializeFont(doc: FontDocument): Font {
  const storage = getStorage();
  const json = doc.toJSON() as unknown as Font;
  return {
    ...json,
    faces: (json.faces ?? []).map((f, index) => ({
      ...f,
      url: storage.publicFontUrl(doc.id, index),
    })),
  };
}

export class FontsService {
  async uploadFromGridFs(
    adminId: string,
    family: string,
    files: StreamedGridFsFile[],
  ): Promise<Font> {
    if (!files.length) throw ApiError.badRequest('No font files uploaded');
    const storage = getStorage();

    const uploadedIds: string[] = [];
    const faces: FontFaceDoc[] = [];

    try {
      for (const file of files) {
        const ext = path.extname(file.originalname).toLowerCase();
        const format = FORMAT_BY_EXT[ext];
        if (!format) throw ApiError.badRequest(`Unsupported font extension: ${ext}`);

        const key = `fonts/${file.sha256.slice(0, 16)}${ext}`;
        const mimeType = MIME_BY_FORMAT[format];
        await storage.updateMetadata(file.gridFsFileId, { storageKey: key });
        uploadedIds.push(file.gridFsFileId);

        const { weight, style } = inferFace(file.originalname);
        faces.push({
          weight,
          style,
          key,
          gridFsFileId: file.gridFsFileId,
          sha256: file.sha256,
          mimeType,
          format,
          sizeBytes: file.sizeBytes,
        });
      }

      const existing = await FontModel.findOne({ family }).exec();
      let doc: FontDocument;
      if (existing) {
        // Delete superseded GridFS face files after merging.
        const replaced = existing.faces.filter((f) =>
          faces.some((n) => n.weight === f.weight && n.style === f.style),
        );
        const merged = existing.faces.filter(
          (f) => !faces.some((n) => n.weight === f.weight && n.style === f.style),
        );
        existing.faces = [...merged, ...faces].sort((a, b) => a.weight - b.weight);
        doc = await existing.save();

        await Promise.allSettled(
          replaced.map((f) =>
            f.gridFsFileId && !uploadedIds.includes(f.gridFsFileId)
              ? storage.deleteById(f.gridFsFileId)
              : Promise.resolve(),
          ),
        );
      } else {
        doc = await FontModel.create({ family, faces, uploadedBy: adminId });
      }

      await Promise.allSettled(
        uploadedIds.map((id) => storage.updateMetadata(id, { assetId: doc.id })),
      );

      await activityService.log(adminId, 'admin', 'font.upload', 'font', doc.id, {
        family,
        storage: 'gridfs',
      });
      return serializeFont(doc);
    } catch (err) {
      await Promise.allSettled(uploadedIds.map((id) => storage.deleteById(id)));
      throw err;
    }
  }

  async findByIdOrThrow(id: string): Promise<FontDocument> {
    if (!mongoose.Types.ObjectId.isValid(id)) throw ApiError.notFound('Font');
    const doc = await FontModel.findById(id).exec();
    if (!doc) throw ApiError.notFound('Font');
    return doc;
  }

  async list(activeOnly: boolean): Promise<Font[]> {
    const filter = activeOnly ? { isActive: true } : {};
    const docs = await FontModel.find(filter).sort({ family: 1 }).exec();
    return docs.map(serializeFont);
  }

  async setActive(adminId: string, id: string, isActive: boolean): Promise<Font> {
    const doc = await this.findByIdOrThrow(id);
    doc.isActive = isActive;
    await doc.save();
    await activityService.log(adminId, 'admin', 'font.update', 'font', id, { isActive });
    return serializeFont(doc);
  }

  async remove(adminId: string, id: string): Promise<void> {
    const doc = await this.findByIdOrThrow(id);
    const storage = getStorage();
    await Promise.allSettled(
      doc.faces.map((f) =>
        f.gridFsFileId ? storage.deleteById(f.gridFsFileId) : storage.deleteByKey(f.key),
      ),
    );
    await doc.deleteOne();
    await activityService.log(adminId, 'admin', 'font.delete', 'font', id);
  }
}

export const fontsService = new FontsService();
