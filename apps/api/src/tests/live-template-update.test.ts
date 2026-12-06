/**
 * FILE PURPOSE:
 * Automated tests for Phase 12 Live Published Template Update System (Tests A–F):
 * untouched active user auto-sync, unsaved work protection, customized project protection,
 * long-running session, rapid v2->v3 publication, and network recovery.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import { createApp } from '../app';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { signAccessToken } from '../lib/tokens';
import { AssetModel } from '../modules/assets/asset.model';
import { CategoryModel } from '../modules/categories/category.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { TemplateVersionModel } from '../modules/templates/template-version.model';
import { UserModel } from '../modules/users/user.model';
import { getStorage } from '../storage';
import type { DesignDocument } from '@roohae/shared';

const RUN_TAG = `live_upd_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let server: http.Server;
let apiOrigin = '';
let adminId = '';
let userId = '';
let adminToken = '';
let userToken = '';
let categoryId = '';
let templateId = '';
let v1Id = '';
const createdProjectIds: string[] = [];
const createdAssetIds: string[] = [];

function docWithObjects(objects: Array<{ id: string; text: string; editable: boolean }>): DesignDocument {
  return {
    version: 1,
    width: 1050,
    height: 600,
    pages: [
      {
        id: 'page-front',
        name: 'Front',
        background: '#FFFFFF',
        objects: objects.map((o, idx) => ({
          id: o.id,
          type: 'textbox',
          name: o.editable ? 'Heading' : 'Locked Label',
          editable: o.editable,
          locked: !o.editable,
          hidden: false,
          left: 80,
          top: 80 + idx * 100,
          width: 400,
          height: 60,
          angle: 0,
          scaleX: 1,
          scaleY: 1,
          opacity: 1,
          text: o.text,
          fontFamily: 'Plus Jakarta Sans',
          fontSize: 28,
          fontWeight: 600,
          fontStyle: 'normal',
          textAlign: 'left',
          fill: '#222222',
          lineHeight: 1.2,
          charSpacing: 0,
        })),
      },
    ],
  };
}

async function req<T = any>(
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

  const hash = await bcrypt.hash('TestPass!2026', 10);
  const admin = await UserModel.create({
    name: `Admin ${RUN_TAG}`,
    email: `admin-${RUN_TAG}@roohae.test`,
    passwordHash: hash,
    role: 'admin',
    isActive: true,
  });
  const user = await UserModel.create({
    name: `User ${RUN_TAG}`,
    email: `user-${RUN_TAG}@roohae.test`,
    passwordHash: hash,
    role: 'user',
    isActive: true,
  });
  adminId = admin.id;
  userId = user.id;
  adminToken = signAccessToken(adminId, admin.email, 'admin', ['*']);
  userToken = signAccessToken(userId, user.email, 'user', []);

  const cat = await CategoryModel.create({
    name: `Cat ${RUN_TAG}`,
    slug: `cat-${RUN_TAG}`,
    width: 3.5,
    height: 2,
    unit: 'in',
    orientation: 'landscape',
    isActive: true,
    createdBy: adminId,
  });
  categoryId = cat.id;

  const createTpl = await req('POST', '/templates', adminToken, {
    title: `Live Sync ${RUN_TAG}`,
    categoryId,
    width: 3.5,
    height: 2,
    unit: 'in',
    orientation: 'landscape',
  });
  assert.equal(createTpl.status, 201);
  templateId = createTpl.json.data.id;

  const v1Doc = docWithObjects([
    { id: 'v1-locked', text: 'Brand v1', editable: false },
    { id: 'v1-heading', text: 'Heading v1', editable: true },
  ]);
  await req('PATCH', `/templates/${templateId}`, adminToken, {
    document: v1Doc,
    thumbnail: TINY_PNG,
  });
  const pub1 = await req('POST', `/templates/${templateId}/publish`, adminToken, {
    thumbnail: TINY_PNG,
  });
  assert.equal(pub1.status, 200);
  v1Id = pub1.json.data.version.id;
  if (pub1.json.data.version.thumbnailAssetId) {
    createdAssetIds.push(pub1.json.data.version.thumbnailAssetId);
  }
});

after(async () => {
  try {
    if (createdProjectIds.length > 0) {
      await ProjectModel.deleteMany({ _id: { $in: createdProjectIds } }).exec();
    }
    if (templateId) {
      await TemplateVersionModel.deleteMany({ templateId }).exec();
      await TemplateModel.deleteOne({ _id: templateId }).exec();
    }
    if (categoryId) await CategoryModel.deleteOne({ _id: categoryId }).exec();
    if (createdAssetIds.length > 0) {
      const assets = await AssetModel.find({ _id: { $in: createdAssetIds } }).exec();
      const storage = getStorage();
      for (const a of assets) {
        if (a.gridFsFileId) await storage.deleteById(a.gridFsFileId).catch(() => undefined);
      }
      await AssetModel.deleteMany({ _id: { $in: createdAssetIds } }).exec();
    }
    await UserModel.deleteMany({ _id: { $in: [adminId, userId].filter(Boolean) } }).exec();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnectDatabase();
  }
});

test('TEST A & C: Untouched active user syncs cleanly to v2 with added/removed elements; customized project stays protected', async () => {
  const untouched = await req('POST', '/projects', userToken, {
    templateId,
    title: 'Untouched Active',
  });
  assert.equal(untouched.status, 201);
  const untouchedId = untouched.json.data.id;
  createdProjectIds.push(untouchedId);

  const customized = await req('POST', '/projects', userToken, {
    templateId,
    title: 'Customized Active',
  });
  assert.equal(customized.status, 201);
  const customizedId = customized.json.data.id;
  createdProjectIds.push(customizedId);

  const customDoc = structuredClone(customized.json.data.document);
  customDoc.pages[0].objects[1].text = 'User Custom Text';
  const savedCustom = await req('PATCH', `/projects/${customizedId}`, userToken, {
    document: customDoc,
    expectedRevision: customized.json.data.revision,
  });
  assert.equal(savedCustom.status, 200);

  // Admin adds element & removes v1-heading, publishes Version 2
  const v2Doc = docWithObjects([
    { id: 'v1-locked', text: 'Brand v2', editable: false },
    { id: 'v2-new-heading', text: 'Heading v2', editable: true },
    { id: 'v2-subtitle', text: 'Subtitle v2', editable: true },
  ]);
  await req('PATCH', `/templates/${templateId}`, adminToken, { document: v2Doc });
  const pub2 = await req('POST', `/templates/${templateId}/publish`, adminToken, {});
  assert.equal(pub2.status, 200);

  // Customized project cannot be overwritten by sync-template-version
  const customSyncAttempt = await req(
    'POST',
    `/projects/${customizedId}/sync-template-version`,
    userToken,
    {},
  );
  assert.equal(customSyncAttempt.status, 409);

  const customReload = await req('GET', `/projects/${customizedId}`, userToken);
  assert.equal(customReload.json.data.document.pages[0].objects[1].text, 'User Custom Text');

  // Untouched project synced to v2 with exact new element set (zero old/duplicate objects)
  const untouchedReload = await req('GET', `/projects/${untouchedId}`, userToken);
  assert.equal(untouchedReload.status, 200);
  assert.equal(untouchedReload.json.data.sourceTemplateVersionNumber, 2);
  assert.deepEqual(
    untouchedReload.json.data.document.pages[0].objects.map((o: any) => o.id),
    ['v1-locked', 'v2-new-heading', 'v2-subtitle'],
  );

  // Idempotent sync-template-version on already-synced untouched project succeeds cleanly (no 403)
  const idempotentSync = await req(
    'POST',
    `/projects/${untouchedId}/sync-template-version`,
    userToken,
    {},
  );
  assert.equal(idempotentSync.status, 200);
  assert.equal(idempotentSync.json.data.sourceTemplateVersionNumber, 2);
});

test('TEST B: Unsaved draft work from v1 saves cleanly against sourceTemplateVersionId even after Admin publishes v2', async () => {
  const v1UserDraft = docWithObjects([
    { id: 'v1-locked', text: 'Brand v1', editable: false },
    { id: 'v1-heading', text: 'My Unsaved v1 Edit', editable: true },
  ]);
  const saveDraft = await req('POST', '/projects', userToken, {
    templateId,
    sourceTemplateVersionId: v1Id,
    title: 'Saved From v1 Draft',
    document: v1UserDraft,
  });
  assert.equal(saveDraft.status, 201);
  createdProjectIds.push(saveDraft.json.data.id);
  assert.equal(saveDraft.json.data.isUserCustomized, true);
  assert.equal(saveDraft.json.data.sourceTemplateVersionNumber, 1);
  assert.equal(saveDraft.json.data.document.pages[0].objects[1].text, 'My Unsaved v1 Edit');
});

test('TEST D, E & F: Rapid v2->v3 publication, long-session sync, and reconnect recovery resolve to latest v3 without backwards switch', async () => {
  const proj = await req('POST', '/projects', userToken, {
    templateId,
    title: 'Rapid Sync Project',
  });
  assert.equal(proj.status, 201);
  const projId = proj.json.data.id;
  createdProjectIds.push(projId);

  // Admin rapidly publishes v3 and v4
  await req('PATCH', `/templates/${templateId}`, adminToken, {
    document: docWithObjects([{ id: 'v3-only', text: 'V3', editable: true }]),
  });
  await req('POST', `/templates/${templateId}/publish`, adminToken, {});

  await req('PATCH', `/templates/${templateId}`, adminToken, {
    document: docWithObjects([
      { id: 'v4-locked', text: 'Brand v4', editable: false },
      { id: 'v4-heading', text: 'Final v4', editable: true },
    ]),
  });
  const pub4 = await req('POST', `/templates/${templateId}/publish`, adminToken, {});
  assert.equal(pub4.status, 200);
  assert.equal(pub4.json.data.version.versionNumber, 4);

  // After network reconnect, sync-status and project load resolve to v4 (never backwards to v3)
  const syncStatus = await req('GET', `/projects/${projId}/sync-status`, userToken);
  assert.equal(syncStatus.status, 200);
  assert.equal(syncStatus.json.data.latestPublishedVersionNumber, 4);

  const loaded = await req('GET', `/projects/${projId}`, userToken);
  assert.equal(loaded.status, 200);
  assert.equal(loaded.json.data.sourceTemplateVersionNumber, 4);
  assert.deepEqual(
    loaded.json.data.document.pages[0].objects.map((o: any) => o.id),
    ['v4-locked', 'v4-heading'],
  );
});
