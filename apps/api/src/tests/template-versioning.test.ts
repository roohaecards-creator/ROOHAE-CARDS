/**
 * FILE PURPOSE:
 * Automated end-to-end tests for Master Template Versioning, Draft Isolation,
 * Publish New Changes Propagation, User Customization Protection, Rollback,
 * GridFS Thumbnail Consistency, Legacy Migration, and Concurrent Publication.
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
import { runTemplateVersionMigration } from '../modules/templates/version-migration';
import { UserModel } from '../modules/users/user.model';
import { getStorage } from '../storage';
import type { DesignDocument } from '@roohae/shared';

const RUN_TAG = `tpl_ver_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_DATA_URL_2 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCKAoFF5f6AAAAAAElFTkSuQmCC';

let server: http.Server;
let apiOrigin = '';
let adminId = '';
let userId = '';
let adminToken = '';
let userToken = '';
let categoryId = '';
let templateId = '';
const createdProjectIds: string[] = [];
const createdAssetIds: string[] = [];

function makeDoc(headingText: string, bg = '#FFFFFF'): DesignDocument {
  return {
    version: 1,
    width: 1050,
    height: 600,
    pages: [
      {
        id: 'page-front',
        name: 'Page 1 Front',
        background: bg,
        objects: [
          {
            id: 'locked-brand',
            type: 'textbox',
            name: 'Brand Crest',
            editable: false,
            locked: true,
            hidden: false,
            left: 80,
            top: 80,
            width: 300,
            height: 60,
            angle: 0,
            scaleX: 1,
            scaleY: 1,
            opacity: 1,
            text: 'ROOHAE',
            fontFamily: 'Plus Jakarta Sans',
            fontSize: 32,
            fontWeight: 700,
            fontStyle: 'normal',
            textAlign: 'left',
            fill: '#222222',
            lineHeight: 1.2,
            charSpacing: 0,
          },
          {
            id: 'editable-heading',
            type: 'textbox',
            name: 'Heading',
            editable: true,
            locked: false,
            hidden: false,
            left: 80,
            top: 200,
            width: 400,
            height: 80,
            angle: 0,
            scaleX: 1,
            scaleY: 1,
            opacity: 1,
            text: headingText,
            fontFamily: 'Plus Jakarta Sans',
            fontSize: 28,
            fontWeight: 500,
            fontStyle: 'normal',
            textAlign: 'left',
            fill: '#333333',
            lineHeight: 1.2,
            charSpacing: 0,
          },
        ],
      },
    ],
  };
}

async function apiReq<T = any>(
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
  const json = (await res.json()) as T;
  return { status: res.status, json };
}

before(async () => {
  await connectDatabase();
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  apiOrigin = `http://127.0.0.1:${addr.port}`;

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

  const createTpl = await apiReq('POST', '/templates', adminToken, {
    title: `Javix Sample ${RUN_TAG}`,
    categoryId,
    width: 3.5,
    height: 2,
    unit: 'in',
    orientation: 'landscape',
  });
  assert.equal(createTpl.status, 201);
  templateId = createTpl.json.data.id;

  const saveV1 = await apiReq('PATCH', `/templates/${templateId}`, adminToken, {
    document: makeDoc('Version 1 Heading', '#FFFFFF'),
    thumbnail: TINY_PNG_DATA_URL,
  });
  assert.equal(saveV1.status, 200);
  if (saveV1.json.data.thumbnailAssetId) createdAssetIds.push(saveV1.json.data.thumbnailAssetId);

  const pubV1 = await apiReq('POST', `/templates/${templateId}/publish`, adminToken, {
    thumbnail: TINY_PNG_DATA_URL,
  });
  assert.equal(pubV1.status, 200);
  assert.equal(pubV1.json.data.version.versionNumber, 1);
  if (pubV1.json.data.version.thumbnailAssetId) {
    createdAssetIds.push(pubV1.json.data.version.thumbnailAssetId);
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

test('Test 1 & 8: Draft save isolates unpublished edits from users and blocks unauthorized access', async () => {
  const adminSaveDraft = await apiReq('PATCH', `/templates/${templateId}`, adminToken, {
    document: makeDoc('Version 2 Draft Only', '#FAF6F0'),
    thumbnail: TINY_PNG_DATA_URL_2,
  });
  assert.equal(adminSaveDraft.status, 200);
  assert.equal(adminSaveDraft.json.data.hasUnpublishedChanges, true);
  assert.equal(adminSaveDraft.json.data.publishedVersionNumber, 1);
  if (adminSaveDraft.json.data.thumbnailAssetId) {
    createdAssetIds.push(adminSaveDraft.json.data.thumbnailAssetId);
  }

  // User still sees Version 1 published document, never the admin draft
  const userView = await apiReq('GET', `/templates/${templateId}`, userToken);
  assert.equal(userView.status, 200);
  const heading = userView.json.data.document.pages[0].objects.find(
    (o: any) => o.id === 'editable-heading',
  );
  assert.equal(heading.text, 'Version 1 Heading');
  assert.equal(userView.json.data.draftDocument, undefined);
  assert.equal(userView.json.data.hasUnpublishedChanges, undefined);

  // Test 8: Regular users cannot save drafts, publish, or inspect version history
  const unauthSave = await apiReq('PATCH', `/templates/${templateId}`, userToken, {
    title: 'Hacked',
  });
  assert.equal(unauthSave.status, 403);

  const unauthPub = await apiReq('POST', `/templates/${templateId}/publish`, userToken, {});
  assert.equal(unauthPub.status, 403);

  const unauthHist = await apiReq('GET', `/templates/${templateId}/versions`, userToken);
  assert.equal(unauthHist.status, 403);
});

test('Test 2, 3, 4 & 5: Publish v2 propagates to untouched projects, preserves customized projects, and protects active unsaved sessions', async () => {
  // Create 3 user projects while v1 is published:
  // 1) Untouched project (no user customization)
  const untouchedCreate = await apiReq('POST', '/projects', userToken, {
    templateId,
    title: 'Untouched User Copy',
  });
  assert.equal(untouchedCreate.status, 201);
  const untouchedId = untouchedCreate.json.data.id;
  createdProjectIds.push(untouchedId);
  assert.equal(untouchedCreate.json.data.isUserCustomized, false);
  assert.equal(untouchedCreate.json.data.sourceTemplateVersionNumber, 1);

  // 2) Customized project (user edits Heading and saves)
  const customCreate = await apiReq('POST', '/projects', userToken, {
    templateId,
    title: 'Customized User Copy',
  });
  assert.equal(customCreate.status, 201);
  const customId = customCreate.json.data.id;
  createdProjectIds.push(customId);

  const customDoc = structuredClone(customCreate.json.data.document);
  customDoc.pages[0].objects.find((o: any) => o.id === 'editable-heading').text = 'My Personal Card';
  const customSave = await apiReq('PATCH', `/projects/${customId}`, userToken, {
    document: customDoc,
    expectedRevision: customCreate.json.data.revision,
  });
  assert.equal(customSave.status, 200);
  assert.equal(customSave.json.data.isUserCustomized, true);
  assert.equal(customSave.json.data.isDetachedFromTemplate, true);

  // 3) Active session project (opened at v1, untouched on server while user has unsaved local edits)
  const activeCreate = await apiReq('POST', '/projects', userToken, {
    templateId,
    title: 'Active Unsaved Copy',
  });
  assert.equal(activeCreate.status, 201);
  const activeId = activeCreate.json.data.id;
  createdProjectIds.push(activeId);

  // Test 2: Admin publishes Version 2
  const pubV2 = await apiReq('POST', `/templates/${templateId}/publish`, adminToken, {
    thumbnail: TINY_PNG_DATA_URL_2,
  });
  assert.equal(pubV2.status, 200);
  assert.equal(pubV2.json.data.version.versionNumber, 2);
  assert.equal(pubV2.json.data.template.hasUnpublishedChanges, false);
  if (pubV2.json.data.version.thumbnailAssetId) {
    createdAssetIds.push(pubV2.json.data.version.thumbnailAssetId);
  }

  // Catalogue reflects Version 2
  const userTplV2 = await apiReq('GET', `/templates/${templateId}`, userToken);
  assert.equal(userTplV2.status, 200);
  assert.equal(
    userTplV2.json.data.document.pages[0].objects.find((o: any) => o.id === 'editable-heading').text,
    'Version 2 Draft Only',
  );

  // Test 3: Untouched user project receives Version 2 on reopen
  const untouchedLoad = await apiReq('GET', `/projects/${untouchedId}`, userToken);
  assert.equal(untouchedLoad.status, 200);
  assert.equal(untouchedLoad.json.data.sourceTemplateVersionNumber, 2);
  assert.equal(
    untouchedLoad.json.data.document.pages[0].objects.find((o: any) => o.id === 'editable-heading')
      .text,
    'Version 2 Draft Only',
  );
  assert.equal(
    untouchedLoad.json.data.thumbnailAssetId,
    pubV2.json.data.version.thumbnailAssetId,
  );

  // Test 4: Customized user project is completely untouched
  const customLoad = await apiReq('GET', `/projects/${customId}`, userToken);
  assert.equal(customLoad.status, 200);
  assert.equal(customLoad.json.data.sourceTemplateVersionNumber, 1);
  assert.equal(
    customLoad.json.data.document.pages[0].objects.find((o: any) => o.id === 'editable-heading')
      .text,
    'My Personal Card',
  );

  // Test 5: Active unsaved session — Admin publishes v3 while user has local unsaved edits on activeId
  const saveV3 = await apiReq('PATCH', `/templates/${templateId}`, adminToken, {
    document: makeDoc('Version 3 Heading', '#F5F0E8'),
  });
  assert.equal(saveV3.status, 200);
  const pubV3 = await apiReq('POST', `/templates/${templateId}/publish`, adminToken, {});
  assert.equal(pubV3.status, 200);
  assert.equal(pubV3.json.data.version.versionNumber, 3);

  const syncStatus = await apiReq('GET', `/projects/${activeId}/sync-status`, userToken);
  assert.equal(syncStatus.status, 200);
  assert.equal(syncStatus.json.data.latestPublishedVersionNumber, 3);

  // User saves their pending local unsaved edits without losing them; project becomes customized
  const activeUnsavedDoc = structuredClone(activeCreate.json.data.document);
  activeUnsavedDoc.pages[0].objects.find((o: any) => o.id === 'editable-heading').text =
    'User Unsaved Local Work';
  const latestActiveRev = (await apiReq('GET', `/projects/${activeId}`, userToken)).json.data
    .revision;
  const saveActiveWork = await apiReq('PATCH', `/projects/${activeId}`, userToken, {
    document: activeUnsavedDoc,
    expectedRevision: latestActiveRev,
  });
  assert.equal(saveActiveWork.status, 200);
  assert.equal(saveActiveWork.json.data.isUserCustomized, true);
  assert.equal(
    saveActiveWork.json.data.document.pages[0].objects.find((o: any) => o.id === 'editable-heading')
      .text,
    'User Unsaved Local Work',
  );
});

test('Test 6 & 7: Multiple immutable versions remain retrievable, thumbnails match, and rollback creates a new version', async () => {
  const listRes = await apiReq('GET', `/templates/${templateId}/versions`, adminToken);
  assert.equal(listRes.status, 200);
  const versions = listRes.json.data;
  assert.ok(versions.length >= 3);

  const v1Meta = versions.find((v: any) => v.versionNumber === 1);
  const v2Meta = versions.find((v: any) => v.versionNumber === 2);
  const v3Meta = versions.find((v: any) => v.versionNumber === 3);
  assert.ok(v1Meta && v2Meta && v3Meta);

  const v1Full = await apiReq('GET', `/templates/${templateId}/versions/${v1Meta.id}`, adminToken);
  const v2Full = await apiReq('GET', `/templates/${templateId}/versions/${v2Meta.id}`, adminToken);
  assert.equal(
    v1Full.json.data.document.pages[0].objects.find((o: any) => o.id === 'editable-heading').text,
    'Version 1 Heading',
  );
  assert.equal(
    v2Full.json.data.document.pages[0].objects.find((o: any) => o.id === 'editable-heading').text,
    'Version 2 Draft Only',
  );
  assert.notEqual(v1Full.json.data.thumbnailAssetId, v2Full.json.data.thumbnailAssetId);

  // Rollback to v1 -> creates Version 4 without mutating v1/v2/v3
  const rollback = await apiReq(
    'POST',
    `/templates/${templateId}/versions/${v1Meta.id}/rollback`,
    adminToken,
  );
  assert.equal(rollback.status, 200);
  assert.equal(rollback.json.data.version.versionNumber, 4);
  assert.equal(rollback.json.data.version.restoredFromVersionNumber, 1);
  assert.equal(
    rollback.json.data.template.document.pages[0].objects.find(
      (o: any) => o.id === 'editable-heading',
    ).text,
    'Version 1 Heading',
  );
});

test('Test 9: Legacy projects without origin metadata are protected by migration and never overwritten', async () => {
  const legacyProject = await ProjectModel.create({
    title: `Legacy Project ${RUN_TAG}`,
    userId,
    templateId,
    width: 1050,
    height: 600,
    unit: 'px',
    document: makeDoc('Legacy Customer Text'),
    lastEditedAt: new Date(),
  });
  createdProjectIds.push(legacyProject.id);

  // Unset tracking fields to simulate pre-migration legacy record
  await ProjectModel.updateOne(
    { _id: legacyProject._id },
    {
      $unset: {
        isUserCustomized: 1,
        isDetachedFromTemplate: 1,
        hasUserSavedChanges: 1,
        sourceTemplateVersionId: 1,
      },
    },
  ).exec();

  const dryReport = await runTemplateVersionMigration({ dryRun: true });
  assert.ok(dryReport.legacyProjectsProtected >= 1);

  const execReport = await runTemplateVersionMigration({ dryRun: false });
  assert.ok(execReport.legacyProjectsProtected >= 1);

  // Publish a new template version; legacy project MUST stay untouched
  await apiReq('PATCH', `/templates/${templateId}`, adminToken, {
    document: makeDoc('Version 5 Heading'),
  });
  const pubV5 = await apiReq('POST', `/templates/${templateId}/publish`, adminToken, {});
  assert.equal(pubV5.status, 200);

  const legacyAfter = await apiReq('GET', `/projects/${legacyProject.id}`, userToken);
  assert.equal(legacyAfter.status, 200);
  assert.equal(legacyAfter.json.data.isUserCustomized, true);
  assert.equal(
    legacyAfter.json.data.document.pages[0].objects.find((o: any) => o.id === 'editable-heading')
      .text,
    'Legacy Customer Text',
  );
});

test('Test 10: Concurrent publish requests maintain consistent version pointers', async () => {
  await apiReq('PATCH', `/templates/${templateId}`, adminToken, {
    document: makeDoc('Concurrent Publish Heading'),
  });

  const [r1, r2] = await Promise.all([
    apiReq('POST', `/templates/${templateId}/publish`, adminToken, {}),
    apiReq('POST', `/templates/${templateId}/publish`, adminToken, {}),
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 409]);

  const winner = r1.status === 200 ? r1.json.data : r2.json.data;
  const tplDb = await TemplateModel.findById(templateId).exec();
  assert.ok(tplDb);
  assert.equal(String(tplDb.publishedVersionId), winner.version.id);
  assert.equal(tplDb.publishedVersionNumber, winner.version.versionNumber);
});
