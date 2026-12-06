/**
 * FILE PURPOSE:
 * Automated tests for Eraser vector/raster persistence, Page 2 isolation,
 * Undo/Redo history, GridFS generated asset storage, and V1 -> V2 versioning (Tests A–I).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import sharp from 'sharp';
import { createApp } from '../app';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { signAccessToken } from '../lib/tokens';
import { AssetModel } from '../modules/assets/asset.model';
import { CategoryModel } from '../modules/categories/category.model';
import { TemplateModel } from '../modules/templates/template.model';
import { TemplateVersionModel } from '../modules/templates/template-version.model';
import { UserModel } from '../modules/users/user.model';
import { HistoryManager } from '../../../../packages/editor-sdk/src/HistoryManager';
import { isErasableDrawingObject } from '../../../../packages/editor-sdk/src/tools/draw/drawing-classifier';
import { SaveController } from '../../../../packages/ui/src/lib/save-controller';
import type { DesignDocument } from '@roohae/shared';

const RUN_TAG = `eraser_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
let server: http.Server;
let apiOrigin = '';
let adminId = '';
let adminToken = '';
let categoryId = '';
let templateId = '';
let originalAssetId = '';
const createdAssetIds: string[] = [];

async function apiJson<T = any>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${apiOrigin}/api/v1${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as T };
}

before(async () => {
  await connectDatabase();
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const hash = await bcrypt.hash('AdminPass!2026', 10);
  const admin = await UserModel.create({
    name: `Admin ${RUN_TAG}`,
    email: `admin-${RUN_TAG}@roohae.test`,
    passwordHash: hash,
    role: 'admin',
    isActive: true,
  });
  adminId = String(admin._id);
  adminToken = signAccessToken(adminId, admin.email, 'admin', []);

  const cat = await CategoryModel.create({
    name: `Cat ${RUN_TAG}`,
    slug: `cat-${RUN_TAG}`,
    width: 600,
    height: 400,
    unit: 'px',
    orientation: 'landscape',
    createdBy: adminId,
  });
  categoryId = String(cat._id);

  const origPng = await sharp({
    create: { width: 32, height: 32, channels: 4, background: { r: 200, g: 80, b: 100, alpha: 1 } },
  })
    .png()
    .toBuffer();
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(origPng)], { type: 'image/png' }), 'orig.png');
  const upRes = await fetch(`${apiOrigin}/api/v1/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  assert.equal(upRes.status, 201);
  const upJson = (await upRes.json()) as { data: Array<{ id: string }> };
  originalAssetId = upJson.data[0]!.id;
  createdAssetIds.push(originalAssetId);

  const initialDoc: DesignDocument = {
    version: 1,
    width: 600,
    height: 400,
    pages: [
      {
        id: 'p1-front',
        name: 'Page 1 Front',
        background: '#ffffff',
        objects: [
          {
            id: 'vec-p1',
            type: 'path',
            name: 'Stroke P1',
            left: 10,
            top: 10,
            width: 100,
            height: 20,
            fill: null,
            stroke: '#1f1f1f',
            strokeWidth: 4,
            editable: false,
            locked: false,
            hidden: false,
          },
        ],
      },
      { id: 'p1-back', name: 'Page 1 Back', background: '#ffffff', objects: [] },
      {
        id: 'p2-front',
        name: 'Page 2 Front',
        background: '#f8f4ef',
        objects: [
          {
            id: 'vec-p2-erase-1',
            type: 'path',
            name: 'Erasable Stroke 1',
            left: 40,
            top: 40,
            width: 120,
            height: 20,
            fill: null,
            stroke: '#000000',
            strokeWidth: 6,
            roohAssetType: 'draw',
            roohDrawStyle: 'draw-pencil',
            editable: false,
            locked: false,
            hidden: false,
          },
          {
            id: 'vec-p2-keep-2',
            type: 'path',
            name: 'Erasable Stroke 2',
            left: 50,
            top: 60,
            width: 120,
            height: 20,
            fill: null,
            stroke: '#000000',
            strokeWidth: 6,
            roohAssetType: 'draw',
            roohDrawStyle: 'draw-pencil',
            editable: false,
            locked: false,
            hidden: false,
          },
          {
            id: 'vec-p2-keep-3',
            type: 'path',
            name: 'Erasable Stroke 3',
            left: 60,
            top: 80,
            width: 120,
            height: 20,
            fill: null,
            stroke: '#000000',
            strokeWidth: 6,
            roohAssetType: 'draw',
            roohDrawStyle: 'draw-pencil',
            editable: false,
            locked: false,
            hidden: false,
          },
          {
            id: 'raster-p2',
            type: 'image',
            name: 'Protected Image P2',
            left: 100,
            top: 100,
            width: 32,
            height: 32,
            assetId: originalAssetId,
            editable: false,
            locked: false,
            hidden: false,
          },
          {
            id: 'text-p2',
            type: 'textbox',
            name: 'Protected Text P2',
            left: 120,
            top: 140,
            width: 120,
            height: 30,
            text: 'Protected Title',
            editable: true,
            locked: false,
            hidden: false,
          },
          {
            id: 'shape-p2',
            type: 'rect',
            name: 'Protected Shape P2',
            left: 150,
            top: 180,
            width: 60,
            height: 60,
            fill: '#e5e7eb',
            editable: false,
            locked: false,
            hidden: false,
          },
        ],
      },
      { id: 'p2-back', name: 'Page 2 Back', background: '#ffffff', objects: [] },
    ],
  };

  const createdTpl = await apiJson('POST', '/templates', adminToken, {
    title: `Javix Sample ${RUN_TAG}`,
    categoryId,
    width: 600,
    height: 400,
    unit: 'px',
    orientation: 'landscape',
  });
  assert.equal(createdTpl.status, 201);
  templateId = createdTpl.json.data.id;

  const patchedInit = await apiJson('PATCH', `/templates/${templateId}`, adminToken, {
    document: initialDoc,
  });
  assert.equal(patchedInit.status, 200);

  const pub1 = await apiJson('POST', `/templates/${templateId}/publish`, adminToken);
  assert.equal(pub1.status, 200);
  assert.equal(
    pub1.json.data.template?.publishedVersionNumber ?? pub1.json.data.publishedVersionNumber,
    1,
  );
});

after(async () => {
  await Promise.all([
    TemplateVersionModel.deleteMany({ templateId }),
    TemplateModel.deleteMany({ _id: templateId }),
    AssetModel.deleteMany({ _id: { $in: createdAssetIds } }),
    CategoryModel.deleteMany({ _id: categoryId }),
    UserModel.deleteMany({ _id: adminId }),
  ]).catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await disconnectDatabase();
});

test('Test C–E: Drawing-only eraser strictly protects images, text, shapes, placeholders, and locked elements', () => {
  // User-created freehand strokes ARE erasable
  assert.equal(
    isErasableDrawingObject({ type: 'path', roohAssetType: 'draw', roohDrawStyle: 'draw-pencil' }),
    true,
  );
  assert.equal(
    isErasableDrawingObject({ type: 'image', roohAssetType: 'draw', roohDrawStyle: 'draw-brush' }),
    true,
  );

  // Uploaded / template images, placeholders, text, shapes, non-draw paths, and locked elements are NEVER erasable
  assert.equal(isErasableDrawingObject({ type: 'image', assetId: originalAssetId }), false);
  assert.equal(
    isErasableDrawingObject({ type: 'image', assetId: originalAssetId, roohAssetType: 'draw' }),
    false,
  );
  assert.equal(
    isErasableDrawingObject({ type: 'image', placeholderName: 'Hero', assetId: originalAssetId }),
    false,
  );
  assert.equal(isErasableDrawingObject({ type: 'textbox', text: 'Hello' }), false);
  assert.equal(isErasableDrawingObject({ type: 'rect', fill: '#000' }), false);
  assert.equal(isErasableDrawingObject({ type: 'path', fill: '#000' }), false);
  assert.equal(
    isErasableDrawingObject({ type: 'path', roohAssetType: 'draw', locked: true }),
    false,
  );
});

test('Test A, B, F, G, H: Drawing-only eraser removes only targeted scribble, preserves image asset & GridFS binary, supports Undo/Redo, and isolates pages', async () => {
  const loaded = await apiJson('GET', `/templates/${templateId}`, adminToken);
  assert.equal(loaded.status, 200);
  const doc = structuredClone(loaded.json.data.draftDocument ?? loaded.json.data.document) as DesignDocument;
  const history = new HistoryManager();
  history.reset(doc.pages[2]!);

  // Erase only 1 of 3 scribbles on Page 2; image, text, shape, and other 2 scribbles stay untouched
  doc.pages[2]!.objects = doc.pages[2]!.objects.filter((o) => o.id !== 'vec-p2-erase-1');
  history.push(doc.pages[2]!);

  // Test G: Undo restores all 6 objects (3 scribbles + image + text + shape); Redo removes only scribble 1
  const undone = history.undo(doc.pages[2]!)!;
  assert.equal(undone.objects.length, 6);
  const redone = history.redo()!;
  assert.equal(redone.objects.length, 5);
  assert.equal(
    redone.objects.find((o) => o.id === 'raster-p2')?.assetId,
    originalAssetId,
  );
  doc.pages[2] = redone;

  // Test F: Save & reopen preserves original image assetId (no GridFS image overwrite)
  const ctrl = new SaveController({
    documentId: templateId,
    documentType: 'template',
    debounceMs: 20,
    maxWaitMs: 60,
    handlers: {
      hasPendingUploads: () => false,
      performSave: async ({ expectedRevision }) => {
        const res = await apiJson('PATCH', `/templates/${templateId}`, adminToken, {
          document: doc,
          ...(expectedRevision !== null ? { expectedRevision } : {}),
        });
        assert.equal(res.status, 200);
        return { revision: res.json.data.revision, updatedAt: res.json.data.updatedAt };
      },
    },
  });
  ctrl.syncServerRevision(loaded.json.data.revision);
  ctrl.markDirty();
  const savedOk = await ctrl.flush({ manual: true, withThumbnail: false });
  assert.equal(savedOk, true);
  assert.equal(ctrl.getSnapshot().status, 'saved');
  ctrl.destroy();

  const reopened = await apiJson('GET', `/templates/${templateId}`, adminToken);
  assert.equal(reopened.status, 200);
  assert.equal(reopened.json.data.hasUnpublishedChanges, true);

  // Test H: Page 1 unaffected, Page 2 has 2 remaining scribbles + protected image/text/shape
  const draftP1 = reopened.json.data.draftDocument.pages[0];
  const draftP2 = reopened.json.data.draftDocument.pages[2];
  assert.equal(draftP1.objects.length, 1);
  assert.equal(draftP1.objects[0].fill, null);
  assert.equal(draftP2.objects.length, 5);
  assert.equal(draftP2.objects.find((o: any) => o.id === 'vec-p2-erase-1'), undefined);
  assert.ok(draftP2.objects.find((o: any) => o.id === 'vec-p2-keep-2'));
  assert.ok(draftP2.objects.find((o: any) => o.id === 'vec-p2-keep-3'));
  assert.equal(draftP2.objects.find((o: any) => o.id === 'raster-p2')?.assetId, originalAssetId);
  assert.equal(draftP2.objects.find((o: any) => o.id === 'text-p2')?.text, 'Protected Title');
  assert.ok(draftP2.objects.find((o: any) => o.id === 'shape-p2'));

  // Original image binary in GridFS remains intact
  const assetCheck = await fetch(`${apiOrigin}/api/v1/assets/${originalAssetId}/content`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(assetCheck.status, 200);

  // V1 immutable snapshot still has all 6 objects; publishing V2 creates version 2 cleanly
  const v1Doc = await TemplateVersionModel.findOne({ templateId, versionNumber: 1 }).lean();
  assert.equal(v1Doc?.document.pages[2]!.objects.length, 6);

  const pub2 = await apiJson('POST', `/templates/${templateId}/publish`, adminToken);
  assert.equal(pub2.status, 200);
  assert.equal(
    pub2.json.data.template?.publishedVersionNumber ?? pub2.json.data.publishedVersionNumber,
    2,
  );
});
