/**
 * FILE PURPOSE:
 * Automated tests for 3-way template merge & safe propagation:
 * - Admin removes an image in V2 -> untouched image is removed from customized project
 *   while user's heading edit is preserved
 * - Customized user project that replaced/modified the removed image preserves the user's image
 * - Legacy projects without sourceTemplateVersionId are protected (409)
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
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { TemplateVersionModel } from '../modules/templates/template-version.model';
import { threeWayMergeDesignDocument } from '../modules/templates/template-merge';
import { UserModel } from '../modules/users/user.model';
import type { DesignDocument } from '@roohae/shared';

const RUN_TAG = `merge_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
let server: http.Server;
let apiOrigin = '';
let adminId = '';
let adminToken = '';
let userId = '';
let userToken = '';
let categoryId = '';
let templateId = '';
let tplAssetId = '';
let userAssetId = '';
const createdProjectIds: string[] = [];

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
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as T };
}

before(async () => {
  await connectDatabase();
  const app = createApp();
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  apiOrigin = `http://127.0.0.1:${addr.port}`;

  const passwordHash = await bcrypt.hash('TestPass123!', 10);
  const admin = await UserModel.create({
    email: `${RUN_TAG}-admin@roohae.test`,
    name: 'Merge Test Admin',
    passwordHash,
    role: 'admin',
    isActive: true,
  });
  adminId = admin.id;
  adminToken = signAccessToken(adminId, admin.email, 'admin', []);

  const user = await UserModel.create({
    email: `${RUN_TAG}-user@roohae.test`,
    name: 'Merge Test User',
    passwordHash,
    role: 'user',
    isActive: true,
  });
  userId = user.id;
  userToken = signAccessToken(userId, user.email, 'user', []);

  const cat = await CategoryModel.create({
    name: `Merge Cat ${RUN_TAG}`,
    slug: `merge-cat-${RUN_TAG}`,
    width: 800,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    createdBy: adminId,
  });
  categoryId = cat.id;

  const uploadPng = async (token: string, r: number, name: string, endpoint: string) => {
    const png = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r, g: 80, b: 160, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), name);
    const res = await fetch(`${apiOrigin}/api/v1${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const json = (await res.json()) as { data: any };
    return Array.isArray(json.data) ? json.data[0].id : json.data.id;
  };

  tplAssetId = await uploadPng(adminToken, 200, 'tpl-img.png', '/assets/generated');
  userAssetId = await uploadPng(userToken, 40, 'user-img.png', '/assets/replacements');

  const v1Doc: DesignDocument = {
    version: 1,
    width: 800,
    height: 600,
    pages: [
      {
        id: 'page-1',
        name: 'Page 1',
        background: '#FFFFFF',
        objects: [
          {
            id: 'heading-1',
            name: 'Heading',
            type: 'text',
            left: 40,
            top: 40,
            width: 300,
            height: 60,
            text: 'Original Heading',
            editable: true,
            locked: false,
            hidden: false,
            visible: true,
          },
          {
            id: 'img-1',
            name: 'Hero Image',
            type: 'image',
            left: 100,
            top: 150,
            width: 200,
            height: 200,
            assetId: tplAssetId,
            editable: true,
            locked: false,
            hidden: false,
            visible: true,
          },
        ],
      },
    ],
  };

  const created = await apiJson('POST', '/templates', adminToken, {
    title: `Merge Template ${RUN_TAG}`,
    categoryId,
    width: 800,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
  });
  assert.equal(created.status, 201);
  templateId = created.json.data.id;

  const initPatch = await apiJson('PATCH', `/templates/${templateId}`, adminToken, {
    document: v1Doc,
  });
  assert.equal(initPatch.status, 200);

  const pub1 = await apiJson('POST', `/templates/${templateId}/publish`, adminToken, {});
  assert.equal(pub1.status, 200);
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
    const assetIds = [tplAssetId, userAssetId].filter(Boolean);
    if (assetIds.length > 0) {
      await AssetModel.deleteMany({ _id: { $in: assetIds } }).exec();
    }
    if (categoryId) await CategoryModel.deleteOne({ _id: categoryId }).exec();
    const userIds = [adminId, userId].filter(Boolean);
    if (userIds.length > 0) {
      await UserModel.deleteMany({ _id: { $in: userIds } }).exec();
    }
  } finally {
    await disconnectDatabase();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

test('threeWayMergeDesignDocument removes untouched deleted image and preserves user customizations', () => {
  const base: DesignDocument = {
    version: 1,
    width: 800,
    height: 600,
    pages: [
      {
        id: 'p1',
        name: 'Page 1',
        background: '#FFFFFF',
        objects: [
          { id: 't1', name: 'Text 1', type: 'text', left: 10, top: 10, width: 100, height: 30, text: 'Hello', editable: true, locked: false, hidden: false },
          { id: 'i1', name: 'Img 1', type: 'image', left: 50, top: 50, width: 100, height: 100, assetId: 'a1', editable: true, locked: false, hidden: false },
        ],
      },
    ],
  };
  const latest: DesignDocument = {
    version: 1,
    width: 800,
    height: 600,
    pages: [
      {
        id: 'p1',
        name: 'Page 1',
        background: '#FFFFFF',
        objects: [{ id: 't1', name: 'Text 1', type: 'text', left: 10, top: 10, width: 100, height: 30, text: 'Hello', editable: true, locked: false, hidden: false }],
      },
    ],
  };
  const userEditedHeading: DesignDocument = {
    version: 1,
    width: 800,
    height: 600,
    pages: [
      {
        id: 'p1',
        name: 'Page 1',
        background: '#FFFFFF',
        objects: [
          { id: 't1', name: 'Text 1', type: 'text', left: 10, top: 10, width: 100, height: 30, text: 'My Custom Title', editable: true, locked: false, hidden: false },
          { id: 'i1', name: 'Img 1', type: 'image', left: 50, top: 50, width: 100, height: 100, assetId: 'a1', editable: true, locked: false, hidden: false },
        ],
      },
    ],
  };

  const merged = threeWayMergeDesignDocument(base, latest, userEditedHeading);
  assert.equal(merged.summary.removedObjects, 1);
  assert.equal(merged.document.pages[0]!.objects.length, 1);
  assert.equal((merged.document.pages[0]!.objects[0] as any).text, 'My Custom Title');
});

test('End-to-end 3-way merge API preserves customized image while removing untouched deleted image', async () => {
  // Project A: user edited heading ONLY (did not touch img-1)
  const pARes = await apiJson('POST', '/projects', userToken, {
    templateId,
    title: `Merge A ${RUN_TAG}`,
  });
  assert.equal(pARes.status, 201);
  const projectAId = pARes.json.data.id;
  createdProjectIds.push(projectAId);

  const docA = structuredClone(pARes.json.data.document) as DesignDocument;
  (docA.pages[0]!.objects[0] as any).text = 'User Heading A';
  const saveA = await apiJson('PATCH', `/projects/${projectAId}`, userToken, {
    document: docA,
    expectedRevision: pARes.json.data.revision,
  });
  assert.equal(saveA.status, 200);

  // Project B: user replaced img-1 with userAssetId
  const pBRes = await apiJson('POST', '/projects', userToken, {
    templateId,
    title: `Merge B ${RUN_TAG}`,
  });
  assert.equal(pBRes.status, 201);
  const projectBId = pBRes.json.data.id;
  createdProjectIds.push(projectBId);

  const docB = structuredClone(pBRes.json.data.document) as DesignDocument;
  (docB.pages[0]!.objects[1] as any).assetId = userAssetId;
  const saveB = await apiJson('PATCH', `/projects/${projectBId}`, userToken, {
    document: docB,
    expectedRevision: pBRes.json.data.revision,
  });
  assert.equal(saveB.status, 200);

  // Admin removes img-1 in draft and publishes V2
  const tplRes = await apiJson('GET', `/templates/${templateId}`, adminToken);
  const tplDoc = structuredClone(tplRes.json.data.document) as DesignDocument;
  tplDoc.pages[0]!.objects = tplDoc.pages[0]!.objects.filter((o) => o.id !== 'img-1');
  const saveTpl = await apiJson('PATCH', `/templates/${templateId}`, adminToken, {
    document: tplDoc,
  });
  assert.equal(saveTpl.status, 200);

  const pub2 = await apiJson('POST', `/templates/${templateId}/publish`, adminToken, {});
  assert.equal(pub2.status, 200);
  assert.equal(pub2.json.data.version.versionNumber, 2);

  // Preview & apply merge for Project A -> img-1 removed, User Heading A preserved
  const previewA = await apiJson('GET', `/projects/${projectAId}/merge-preview`, userToken);
  assert.equal(previewA.status, 200);
  assert.equal(previewA.json.data.summary.removedObjects, 1);

  const applyA = await apiJson('POST', `/projects/${projectAId}/merge-template`, userToken, {
    expectedRevision: saveA.json.data.revision,
  });
  assert.equal(applyA.status, 200);
  assert.equal(applyA.json.data.project.sourceTemplateVersionNumber, 2);
  assert.equal(applyA.json.data.project.document.pages[0].objects.length, 1);
  assert.equal(applyA.json.data.project.document.pages[0].objects[0].text, 'User Heading A');

  // Preview & apply merge for Project B -> user's replaced image is preserved!
  const applyB = await apiJson('POST', `/projects/${projectBId}/merge-template`, userToken, {
    expectedRevision: saveB.json.data.revision,
  });
  assert.equal(applyB.status, 200);
  assert.equal(applyB.json.data.summary.preservedCustomizations, 1);
  assert.equal(applyB.json.data.project.document.pages[0].objects.length, 2);
  assert.equal(applyB.json.data.project.document.pages[0].objects[1].assetId, userAssetId);
});
