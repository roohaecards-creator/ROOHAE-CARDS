/**
 * FILE PURPOSE:
 * Automated tests for Image Upload State Machine, SaveController upload synchronization,
 * local recovery reconciliation, upload failure retry, and GridFS persistence (Tests A–E).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import sharp from 'sharp';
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
import { GRIDFS_BUCKET_NAME } from '../storage/gridfs.storage';
import {
  ImageUploadTracker,
  savePendingUploadMeta,
  loadPendingUploadMeta,
  clearPendingUploadMeta,
} from '../../../../packages/ui/src/lib/image-upload-state';
import { computeUploadTimeoutMs, classifyUploadError } from '../../../../packages/ui/src/lib/api';
import { SaveController } from '../../../../packages/ui/src/lib/save-controller';
import { evaluateRecoveryDraft } from '../../../../packages/ui/src/lib/recovery-logic';
import type { DesignDocument } from '@roohae/shared';

const RUN_TAG = `img_sync_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let server: http.Server;
let apiOrigin = '';
let adminId = '';
let userId = '';
let adminToken = '';
let userToken = '';
let categoryId = '';
let templateId = '';
let baseAssetId = '';
const createdProjectIds: string[] = [];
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

async function uploadPng(token: string, name: string) {
  const form = new FormData();
  form.append('file', new Blob([PNG_1X1], { type: 'image/png' }), name);
  const res = await fetch(`${apiOrigin}/api/v1/assets/replacements`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  assert.equal(res.status, 201);
  const json = (await res.json()) as { data: Array<{ id: string; url: string }> | { id: string; url: string } };
  const asset = Array.isArray(json.data) ? json.data[0]! : json.data;
  createdAssetIds.push(asset.id);
  return asset;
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

  const baseForm = new FormData();
  baseForm.append('files', new Blob([PNG_1X1], { type: 'image/png' }), 'base-photo.png');
  const baseUpload = await fetch(`${apiOrigin}/api/v1/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: baseForm,
  });
  assert.equal(baseUpload.status, 201);
  baseAssetId = ((await baseUpload.json()) as any).data[0].id;
  createdAssetIds.push(baseAssetId);

  const tplDoc: DesignDocument = {
    version: 1,
    width: 1050,
    height: 600,
    pages: [
      {
        id: 'page-front',
        name: 'Front',
        background: '#FFFFFF',
        objects: [
          {
            id: 'editable-photo',
            type: 'Image',
            name: 'Customer Photo',
            editable: true,
            locked: false,
            hidden: false,
            left: 100,
            top: 100,
            width: 200,
            height: 200,
            angle: 0,
            scaleX: 1,
            scaleY: 1,
            opacity: 1,
            assetId: baseAssetId,
            allowCustomUpload: true,
          },
        ],
      },
    ],
  };

  const tpl = await apiJson('POST', '/templates', adminToken, {
    title: `Photo Card ${RUN_TAG}`,
    categoryId,
    width: 3.5,
    height: 2,
    unit: 'in',
    orientation: 'landscape',
  });
  templateId = tpl.json.data.id;
  await apiJson('PATCH', `/templates/${templateId}`, adminToken, { document: tplDoc });
  await apiJson('POST', `/templates/${templateId}/publish`, adminToken, {});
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

test('Test A & E: Image selection uploads to GridFS, attaches permanent assetId, saves, and loads cleanly after reopen', async () => {
  const prj = await apiJson('POST', '/projects', userToken, { templateId, title: 'Photo Project' });
  assert.equal(prj.status, 201);
  const projectId = prj.json.data.id;
  createdProjectIds.push(projectId);
  let doc = structuredClone(prj.json.data.document) as DesignDocument;

  const tracker = new ImageUploadTracker();
  const fakeFile = new File([PNG_1X1], 'user-upload.png', { type: 'image/png' });
  const opId = tracker.startSelection('editable-photo', fakeFile, 'blob:local-preview');
  assert.equal(tracker.get('editable-photo')?.state, 'SELECTED');

  const uploadPromise = uploadPng(userToken, 'user-upload.png');
  tracker.markUploading('editable-photo', opId, uploadPromise);
  assert.equal(tracker.hasPendingUploads(), true);

  const uploaded = await uploadPromise;
  tracker.markAssetCreated('editable-photo', opId, uploaded.id);
  assert.equal(tracker.get('editable-photo')?.state, 'ASSET_CREATED');

  doc.pages[0]!.objects[0]!.assetId = uploaded.id;
  (doc.pages[0]!.objects[0] as any).userReplaced = true;
  tracker.markAttached('editable-photo', uploaded.id);
  assert.equal(tracker.get('editable-photo')?.state, 'ATTACHED_TO_DOCUMENT');

  const ctrl = new SaveController({
    documentId: projectId,
    documentType: 'project',
    debounceMs: 20,
    maxWaitMs: 60,
    retryDelaysMs: [20, 20],
    handlers: {
      hasPendingUploads: () => tracker.hasPendingUploads(),
      hasFailedUploads: () => tracker.hasFailedUploads(),
      waitForPendingUploads: () => tracker.waitForPendingUploads(),
      performSave: async ({ expectedRevision }) => {
        const res = await apiJson('PATCH', `/projects/${projectId}`, userToken, {
          document: doc,
          ...(expectedRevision !== null ? { expectedRevision } : {}),
        });
        assert.equal(res.status, 200);
        tracker.markAllAttachedPersisted();
        return { revision: res.json.data.revision, updatedAt: res.json.data.updatedAt };
      },
    },
  });
  ctrl.syncServerRevision(prj.json.data.revision);
  ctrl.markDirty();
  const ok = await ctrl.flush({ manual: true, withThumbnail: false });
  assert.equal(ok, true);
  assert.equal(tracker.get('editable-photo')?.state, 'COMPLETED');
  ctrl.destroy();
  tracker.dispose();

  // Test E: Reopen project & verify GridFS asset streams cleanly with no blob/data URLs
  const reopened = await apiJson('GET', `/projects/${projectId}`, userToken);
  assert.equal(reopened.status, 200);
  const savedAssetId = reopened.json.data.document.pages[0].objects[0].assetId;
  assert.equal(savedAssetId, uploaded.id);
  assert.ok(!savedAssetId.startsWith('blob:') && !savedAssetId.startsWith('data:'));

  const assetRes = await fetch(`${apiOrigin}/api/v1/assets/${savedAssetId}/content`, {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  assert.equal(assetRes.status, 200);
});

test('Test B: Slow upload prevents "All changes saved" and SaveController waits for upload completion', async () => {
  const prj = await apiJson('POST', '/projects', userToken, { templateId, title: 'Slow Upload' });
  const projectId = prj.json.data.id;
  createdProjectIds.push(projectId);
  let doc = structuredClone(prj.json.data.document) as DesignDocument;

  const tracker = new ImageUploadTracker();
  const fakeFile = new File([PNG_1X1], 'slow.png', { type: 'image/png' });
  const opId = tracker.startSelection('editable-photo', fakeFile, 'blob:slow-preview');

  let resolveUpload!: (val: { id: string; url: string }) => void;
  const slowPromise = new Promise<{ id: string; url: string }>((r) => {
    resolveUpload = r;
  });
  tracker.markUploading('editable-photo', opId, slowPromise);

  const ctrl = new SaveController({
    documentId: projectId,
    documentType: 'project',
    debounceMs: 20,
    maxWaitMs: 60,
    retryDelaysMs: [20, 20],
    handlers: {
      hasPendingUploads: () => tracker.hasPendingUploads(),
      hasFailedUploads: () => tracker.hasFailedUploads(),
      waitForPendingUploads: () => tracker.waitForPendingUploads(),
      performSave: async ({ expectedRevision }) => {
        const res = await apiJson('PATCH', `/projects/${projectId}`, userToken, {
          document: doc,
          ...(expectedRevision !== null ? { expectedRevision } : {}),
        });
        tracker.markAllAttachedPersisted();
        return { revision: res.json.data.revision, updatedAt: res.json.data.updatedAt };
      },
    },
  });
  ctrl.syncServerRevision(prj.json.data.revision);

  // Even before markDirty, toolbar MUST NOT say 'saved' while upload is pending
  assert.notEqual(ctrl.getSnapshot().status, 'saved');
  assert.equal(ctrl.getSnapshot().hasUnsavedChanges, true);

  ctrl.markDirty();
  const savePromise = ctrl.flush({ manual: true, withThumbnail: false });
  await sleep(60);
  assert.equal(ctrl.getSnapshot().status, 'saving');

  const uploaded = await uploadPng(userToken, 'slow-done.png');
  doc.pages[0]!.objects[0]!.assetId = uploaded.id;
  tracker.markAssetCreated('editable-photo', opId, uploaded.id);
  tracker.markAttached('editable-photo', uploaded.id);
  resolveUpload(uploaded);

  const ok = await savePromise;
  assert.equal(ok, true);
  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(tracker.get('editable-photo')?.state, 'COMPLETED');
  ctrl.destroy();
  tracker.dispose();
});

test('Test C & D: Upload failure preserves local file, blocks false "saved", allows retry, and reconciles recovery draft', async () => {
  const prj = await apiJson('POST', '/projects', userToken, { templateId, title: 'Retry & Recovery' });
  const projectId = prj.json.data.id;
  createdProjectIds.push(projectId);
  let doc = structuredClone(prj.json.data.document) as DesignDocument;

  const tracker = new ImageUploadTracker();
  const fakeFile = new File([PNG_1X1], 'retry.png', { type: 'image/png' });
  const op1 = tracker.startSelection('editable-photo', fakeFile, 'blob:retry-preview');
  const failPromise = new Promise<never>((_, rej) =>
    setTimeout(() => rej(new Error('Network offline')), 15),
  );
  tracker.markUploading('editable-photo', op1, failPromise);
  await failPromise.catch((err) => tracker.markFailed('editable-photo', op1, err.message));

  assert.equal(tracker.get('editable-photo')?.state, 'FAILED');
  assert.ok(tracker.get('editable-photo')?.pendingFile);
  // Original assetId in document remains untouched on failure
  assert.equal(doc.pages[0]!.objects[0]!.assetId, baseAssetId);

  let draftCleared = false;
  const ctrl = new SaveController({
    documentId: projectId,
    documentType: 'project',
    debounceMs: 20,
    maxWaitMs: 60,
    retryDelaysMs: [20, 20],
    handlers: {
      hasPendingUploads: () => tracker.hasPendingUploads(),
      hasFailedUploads: () => tracker.hasFailedUploads(),
      waitForPendingUploads: () => tracker.waitForPendingUploads(),
      onDraftClear: () => {
        draftCleared = true;
      },
      performSave: async ({ expectedRevision }) => {
        const res = await apiJson('PATCH', `/projects/${projectId}`, userToken, {
          document: doc,
          ...(expectedRevision !== null ? { expectedRevision } : {}),
        });
        tracker.markAllAttachedPersisted();
        return { revision: res.json.data.revision, updatedAt: res.json.data.updatedAt };
      },
    },
  });
  ctrl.syncServerRevision(prj.json.data.revision);
  ctrl.markDirty();

  // Save must refuse false success while an upload is failed
  const failedSave = await ctrl.flush({ manual: true, withThumbnail: false });
  assert.equal(failedSave, false);
  assert.equal(ctrl.getSnapshot().status, 'error');
  assert.equal(draftCleared, false);

  // Test C: Simulate recovery reconciliation + retry upload
  const recoveryDecision = evaluateRecoveryDraft(
    {
      documentId: projectId,
      documentType: 'project',
      localRevision: 1,
      assetIds: [baseAssetId],
      title: 'Retry & Recovery',
      document: doc,
      savedAt: Date.now(),
      baseRevision: prj.json.data.revision,
    },
    prj.json.data.revision,
    prj.json.data.updatedAt,
  );
  assert.equal(recoveryDecision, 'restore');

  const op2 = tracker.startSelection(
    'editable-photo',
    tracker.get('editable-photo')!.pendingFile!,
    'blob:retry-2',
    op1,
  );
  assert.equal(op2, op1);
  assert.equal(tracker.get('editable-photo')?.state, 'RETRYING');
  const retryPromise = uploadPng(userToken, 'retry-success.png');
  tracker.markUploading('editable-photo', op2, retryPromise);
  const uploaded = await retryPromise;
  doc.pages[0]!.objects[0]!.assetId = uploaded.id;
  tracker.markAssetCreated('editable-photo', op2, uploaded.id);
  tracker.markAttached('editable-photo', uploaded.id);

  ctrl.markDirty();
  const retriedSave = await ctrl.flush({ manual: true, withThumbnail: false });
  assert.equal(retriedSave, true);
  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(draftCleared, true);
  assert.equal(tracker.get('editable-photo')?.state, 'COMPLETED');
  ctrl.destroy();
  tracker.dispose();
});

test('Test F: Idempotent X-Upload-Operation-Id retry returns existing GridFS asset without duplicates', async () => {
  const opId = `idem_${RUN_TAG}_${crypto.randomBytes(4).toString('hex')}`;
  const uniquePng = await sharp({
    create: {
      width: 4,
      height: 4,
      channels: 3,
      background: {
        r: Math.floor(Math.random() * 255),
        g: Math.floor(Math.random() * 255),
        b: Math.floor(Math.random() * 255),
      },
    },
  })
    .png()
    .toBuffer();

  async function postWithOpId() {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(uniquePng)], { type: 'image/png' }), 'idem-test.png');
    const res = await fetch(`${apiOrigin}/api/v1/assets/replacements`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'X-Upload-Operation-Id': opId,
      },
      body: form,
    });
    assert.equal(res.status, 201);
    const json = (await res.json()) as { data: Array<{ id: string; url: string; storageKey: string }> };
    return json.data[0]!;
  }

  const first = await postWithOpId();
  createdAssetIds.push(first.id);

  // Simulate client retry after a 20s client timeout when server actually finished GridFS write
  const [retry1, retry2] = await Promise.all([postWithOpId(), postWithOpId()]);
  assert.equal(retry1.id, first.id);
  assert.equal(retry2.id, first.id);
  assert.equal(retry1.storageKey, first.storageKey);

  const assetCount = await AssetModel.countDocuments({ uploadedBy: userId, uploadOperationId: opId });
  assert.equal(assetCount, 1);

  const assetDoc = await AssetModel.findById(first.id).exec();
  assert.ok(assetDoc?.gridFsFileId);
  const filesCount = await mongoose.connection.db!
    .collection(`${GRIDFS_BUCKET_NAME}.files`)
    .find({ _id: new mongoose.mongo.ObjectId(assetDoc.gridFsFileId) })
    .toArray();
  assert.equal(filesCount.length, 1);
});

test('Test G: Adaptive upload timeout bounds & upload error classification', () => {
  assert.equal(computeUploadTimeoutMs(1024), 90_000);
  assert.ok(computeUploadTimeoutMs(10 * 1024 * 1024) >= 120_000);
  assert.equal(computeUploadTimeoutMs(80 * 1024 * 1024), 180_000);

  assert.equal(
    classifyUploadError({ isAxiosError: true, code: 'ECONNABORTED', message: 'timeout of 20000ms exceeded' }).category,
    'timeout',
  );
  assert.equal(
    classifyUploadError({ isAxiosError: true, response: { status: 401 }, message: 'Unauthorized' }).category,
    'auth',
  );
  assert.equal(
    classifyUploadError({ isAxiosError: true, response: { status: 413 }, message: 'Payload Too Large' }).category,
    'validation',
  );
  assert.equal(
    classifyUploadError({ isAxiosError: true, response: { status: 503 }, message: 'Service Unavailable' }).category,
    'storage',
  );
  assert.equal(
    classifyUploadError({ isAxiosError: true, message: 'Network Error' }).category,
    'network',
  );
});

test('Test H: Concurrent uploads, failure isolation, and pending-upload recovery metadata', async () => {
  const memStore = new Map<string, string>();
  const origStorage = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage: unknown }).localStorage = {
    getItem: (k: string) => memStore.get(k) ?? null,
    setItem: (k: string, v: string) => {
      memStore.set(k, v);
    },
    removeItem: (k: string) => {
      memStore.delete(k);
    },
  };

  try {
    const tracker = new ImageUploadTracker();
    const f1 = new File([PNG_1X1], 'one.png', { type: 'image/png' });
    const f2 = new File([PNG_1X1], 'two.png', { type: 'image/png' });
    const op1 = tracker.startSelection('ph-1', f1, 'blob:1');
    const op2 = tracker.startSelection('ph-2', f2, 'blob:2');

    const p1 = uploadPng(userToken, 'one.png');
    const p2 = Promise.reject(new Error('Simulated network drop'));
    tracker.markUploading('ph-1', op1, p1);
    tracker.markUploading('ph-2', op2, p2);
    tracker.updateProgress('ph-1', op1, PNG_1X1.length, PNG_1X1.length);

    const a1 = await p1;
    tracker.markAssetCreated('ph-1', op1, a1.id);
    tracker.markAttached('ph-1', a1.id);

    await p2.catch((err) => tracker.markFailed('ph-2', op2, err.message, 'network'));
    assert.equal(tracker.hasPendingUploads(), false);
    assert.equal(tracker.hasFailedUploads(), true);

    savePendingUploadMeta('proj_test_h', tracker.getAll());
    const loaded = loadPendingUploadMeta('proj_test_h');
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]!.placeholderId, 'ph-2');
    assert.equal(loaded[0]!.operationId, op2);

    clearPendingUploadMeta('proj_test_h');
    assert.equal(loadPendingUploadMeta('proj_test_h').length, 0);
    tracker.dispose();
  } finally {
    if (origStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      (globalThis as { localStorage: unknown }).localStorage = origStorage;
    }
  }
});
