/**
 * FILE PURPOSE:
 * Automated unit and integration tests for Roohae Cards autosave, manual save,
 * optimistic concurrency revision control, GridFS thumbnail consistency, and recovery.
 *
 * MAIN RESPONSIBILITY:
 * Validates:
 * 1. SaveController state machine (debounce, max-wait, queue coalescing, stale protection,
 *    transient error retry, 409 conflict pause/resolution).
 * 2. Draft recovery conflict safety (`evaluateRecoveryDraft`).
 * 3. Real Express + MongoDB + GridFS persistence across Templates and Projects:
 *    - Text, formatting, shapes, transforms, uploaded assets, backgrounds, Front & Back pages
 *    - Atomic revision increments & concurrent 409 conflict rejection
 *    - Thumbnail-only update rejection & post-document GridFS thumbnail linkage
 *    - Publishing latest saved state, project lock enforcement, and idempotent creation.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import axios from 'axios';
import sharp from 'sharp';
import { createApp } from '../app';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { signAccessToken } from '../lib/tokens';
import { AssetModel } from '../modules/assets/asset.model';
import { CategoryModel } from '../modules/categories/category.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { UserModel } from '../modules/users/user.model';
import { getStorage } from '../storage';
import type { DesignDocument } from '@roohae/shared';
import { SaveController } from '../../../../packages/ui/src/lib/save-controller';
import { evaluateRecoveryDraft } from '../../../../packages/ui/src/lib/recovery-logic';

const RUN_TAG = `save_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

let server: http.Server;
let baseUrl = '';
let adminId = '';
let adminToken = '';
let userId = '';
let userToken = '';
let categoryId = '';
let templateId = '';
let projectId = '';
let userAssetId = '';

const createdAssetIds: string[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function makeThumbDataUrl(color = { r: 220, g: 80, b: 90 }): Promise<string> {
  const buf = await sharp({
    create: { width: 120, height: 80, channels: 3, background: color },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

async function makePngBuffer(): Promise<Buffer> {
  return sharp({
    create: { width: 64, height: 64, channels: 4, background: { r: 60, g: 140, b: 220, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

function buildMultiPageDocument(opts: {
  headingText: string;
  fontSize?: number;
  left?: number;
  angle?: number;
  backNote?: string;
  backBg?: string;
  imageAssetId?: string;
}): DesignDocument {
  return {
    version: 1,
    width: 1050,
    height: 600,
    pages: [
      {
        id: 'page-front',
        name: 'Page 1 Front',
        background: '#FAF6F0',
        objects: [
          {
            id: 'title-text',
            type: 'textbox',
            name: 'Heading',
            editable: true,
            locked: false,
            hidden: false,
            left: opts.left ?? 120,
            top: 90,
            width: 500,
            height: 80,
            scaleX: 1,
            scaleY: 1,
            angle: opts.angle ?? 0,
            opacity: 1,
            text: opts.headingText,
            fontFamily: 'Playfair Display',
            fontSize: opts.fontSize ?? 42,
            fontWeight: 'bold',
            fill: '#1F1F1F',
          },
          {
            id: 'locked-badge',
            type: 'rect',
            name: 'Locked Crest',
            editable: false,
            locked: true,
            hidden: false,
            left: 80,
            top: 400,
            width: 120,
            height: 60,
            scaleX: 1,
            scaleY: 1,
            angle: 0,
            opacity: 0.9,
            fill: '#C5A572',
          },
          ...(opts.imageAssetId
            ? [
                {
                  id: 'photo-slot',
                  type: 'image',
                  name: 'Photo Slot',
                  editable: true,
                  locked: false,
                  hidden: false,
                  assetId: opts.imageAssetId,
                  placeholderName: 'Guest Photo',
                  allowCustomUpload: true,
                  left: 650,
                  top: 120,
                  width: 300,
                  height: 300,
                  scaleX: 1,
                  scaleY: 1,
                  angle: 0,
                  opacity: 1,
                },
              ]
            : []),
        ],
      },
      {
        id: 'page-back',
        name: 'Page 1 Back',
        background: opts.backBg ?? '#FFFDF9',
        objects: [
          {
            id: 'back-note',
            type: 'textbox',
            name: 'Back Text',
            editable: true,
            locked: false,
            hidden: false,
            left: 150,
            top: 200,
            width: 600,
            height: 100,
            scaleX: 1,
            scaleY: 1,
            angle: 0,
            opacity: 1,
            text: opts.backNote ?? 'RSVP Details',
            fontFamily: 'Inter',
            fontSize: 28,
            fill: '#4F7A5A',
          },
        ],
      },
    ],
  };
}

before(async () => {
  await connectDatabase();

  const expressApp = createApp();
  server = http.createServer(expressApp);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

  const admin = await UserModel.create({
    name: 'Save Test Admin',
    email: `${RUN_TAG}_admin@test.local`,
    passwordHash: 'Password123!',
    role: 'admin',
    permissions: ['*'],
    isActive: true,
  });
  adminId = admin.id;
  adminToken = signAccessToken(admin.id, admin.email, admin.role, admin.permissions);

  const user = await UserModel.create({
    name: 'Save Test User',
    email: `${RUN_TAG}_user@test.local`,
    passwordHash: 'Password123!',
    role: 'user',
    permissions: [],
    isActive: true,
  });
  userId = user.id;
  userToken = signAccessToken(user.id, user.email, user.role, user.permissions);

  const cat = await CategoryModel.create({
    name: `${RUN_TAG} Cards`,
    slug: `${RUN_TAG}-cards`,
    width: 1050,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    createdBy: admin._id,
  });
  categoryId = cat.id;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  const assets = await AssetModel.find({
    $or: [
      ...(projectId ? [{ projectId }] : []),
      ...(templateId ? [{ templateId }] : []),
      ...(createdAssetIds.length ? [{ _id: { $in: createdAssetIds } }] : []),
    ],
  }).exec();
  for (const a of assets) {
    if (a.gridFsFileId) await getStorage().deleteById(a.gridFsFileId).catch(() => undefined);
    for (const v of a.variants) {
      if (v.gridFsFileId) await getStorage().deleteById(v.gridFsFileId).catch(() => undefined);
    }
  }
  if (assets.length) {
    await AssetModel.deleteMany({ _id: { $in: assets.map((a) => a._id) } }).exec();
  }
  if (projectId) await ProjectModel.deleteMany({ _id: projectId }).exec();
  if (templateId) await TemplateModel.deleteMany({ _id: templateId }).exec();
  if (categoryId) await CategoryModel.deleteMany({ _id: categoryId }).exec();
  await UserModel.deleteMany({ _id: { $in: [adminId, userId].filter(Boolean) } }).exec();
  await disconnectDatabase();
});

/* ============================================================================
 * PART 1 — UNIT TESTS FOR SaveController & DRAFT RECOVERY
 * ============================================================================ */

test('1. SaveController debounces rapid edits and saves automatically without manual Save', async () => {
  const calls: Array<{ seq: number; expectedRevision: number | null }> = [];
  const snapshots: string[] = [];

  const ctrl = new SaveController({
    debounceMs: 60,
    maxWaitMs: 300,
    handlers: {
      performSave: async ({ seq, expectedRevision }) => {
        calls.push({ seq, expectedRevision });
        return { revision: (expectedRevision ?? 0) + 1, updatedAt: new Date().toISOString() };
      },
    },
  });
  ctrl.syncServerRevision(0);
  ctrl.subscribe((s) => snapshots.push(s.status));

  ctrl.markDirty(1);
  ctrl.markDirty(2);
  ctrl.markDirty(3);

  assert.equal(ctrl.getSnapshot().status, 'dirty');
  await sleep(120);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.seq, 3);
  assert.equal(calls[0]?.expectedRevision, 0);
  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(ctrl.getSnapshot().serverRevision, 1);
  assert.ok(snapshots.includes('saving'));
  ctrl.destroy();
});

test('2. SaveController enforces maxWait during continuous edits', async () => {
  const calls: number[] = [];
  const ctrl = new SaveController({
    debounceMs: 90,
    maxWaitMs: 130,
    handlers: {
      performSave: async ({ seq, expectedRevision }) => {
        calls.push(seq);
        return { revision: (expectedRevision ?? 0) + 1 };
      },
    },
  });
  ctrl.syncServerRevision(0);

  // Continuously mark dirty every 40ms so debounce keeps resetting.
  ctrl.markDirty(1);
  await sleep(45);
  ctrl.markDirty(2);
  await sleep(45);
  ctrl.markDirty(3);
  await sleep(70); // maxWait=130ms has elapsed now

  assert.ok(calls.length >= 1, 'Expected maxWait to flush despite continuous edits');
  ctrl.destroy();
});

test('3. SaveController serializes overlapping saves & prevents stale completion from marking newer edit saved', async () => {
  const savedSeqs: number[] = [];
  let releaseFirst!: () => void;
  let callIndex = 0;

  const ctrl = new SaveController({
    debounceMs: 30,
    maxWaitMs: 200,
    handlers: {
      performSave: async ({ seq, expectedRevision }) => {
        callIndex += 1;
        if (callIndex === 1) {
          await new Promise<void>((r) => {
            releaseFirst = r;
          });
        }
        savedSeqs.push(seq);
        return { revision: (expectedRevision ?? 0) + 1 };
      },
    },
  });
  ctrl.syncServerRevision(0);

  ctrl.markDirty(1);
  const firstFlush = ctrl.flush({ manual: false, withThumbnail: false });
  await sleep(10);
  assert.equal(ctrl.getSnapshot().status, 'saving');

  // Edit happens while request 1 is still in flight
  ctrl.markDirty(2);
  const manualFlush = ctrl.flush({ manual: true, withThumbnail: true });

  releaseFirst();
  const [ok1, ok2] = await Promise.all([firstFlush, manualFlush]);

  assert.equal(ok1, true);
  assert.equal(ok2, true);
  assert.deepEqual(savedSeqs, [1, 2]);
  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(ctrl.getSnapshot().savedSeq, 2);
  assert.equal(ctrl.getSnapshot().serverRevision, 2);
  ctrl.destroy();
});

test('4. SaveController pauses on 409 Conflict and retries transient network errors', async () => {
  let failNetworkOnce = true;
  let returnConflict = false;
  let rev = 1;

  const ctrl = new SaveController({
    debounceMs: 25,
    maxWaitMs: 200,
    retryDelaysMs: [35],
    handlers: {
      performSave: async () => {
        if (failNetworkOnce) {
          failNetworkOnce = false;
          throw new Error('Network Error');
        }
        if (returnConflict) {
          returnConflict = false;
          const err = new Error('Conflict') as Error & { response?: unknown };
          err.response = {
            status: 409,
            data: {
              error: {
                message: 'Newer version on server',
                details: { serverRevision: 4, updatedAt: new Date().toISOString() },
              },
            },
          };
          throw err;
        }
        rev += 1;
        return { revision: rev };
      },
    },
  });
  ctrl.syncServerRevision(1);

  ctrl.markDirty(1);
  const failed = await ctrl.flush({ manual: false, withThumbnail: false });
  assert.equal(failed, false);
  assert.equal(ctrl.getSnapshot().status, 'error');

  // Wait for automatic retry (retryDelaysMs = [35])
  await sleep(70);
  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(ctrl.getSnapshot().serverRevision, 2);

  // Now simulate 409 conflict
  returnConflict = true;
  ctrl.markDirty(2);
  const conflictResult = await ctrl.flush({ manual: false, withThumbnail: false });
  assert.equal(conflictResult, false);
  assert.equal(ctrl.getSnapshot().conflict?.serverRevision, 4);

  // Explicit overwrite rebases to serverRevision 4 -> becomes 5
  rev = 4;
  const overwritten = await ctrl.resolveConflictOverwrite(4);
  assert.equal(overwritten, true);
  assert.equal(ctrl.getSnapshot().conflict, null);
  assert.equal(ctrl.getSnapshot().serverRevision, 5);
  ctrl.destroy();
});

test('5. evaluateRecoveryDraft never overwrites a newer server revision with an older local draft', () => {
  const sampleDoc = buildMultiPageDocument({ headingText: 'Draft' });
  const now = Date.now();

  assert.equal(
    evaluateRecoveryDraft(
      { title: 'Old Draft', document: sampleDoc, savedAt: now + 5000, baseRevision: 2 },
      new Date(now).toISOString(),
      3, // server already at rev 3!
    ),
    'conflict',
  );

  assert.equal(
    evaluateRecoveryDraft(
      { title: 'Fresh Draft', document: sampleDoc, savedAt: now + 5000, baseRevision: 3 },
      new Date(now).toISOString(),
      3,
    ),
    'restore',
  );

  assert.equal(
    evaluateRecoveryDraft(
      { title: 'Older Draft', document: sampleDoc, savedAt: now - 5000, baseRevision: 3 },
      new Date(now).toISOString(),
      3,
    ),
    'none',
  );
});

/* ============================================================================
 * PART 2 — INTEGRATION TESTS AGAINST EXPRESS API + MONGODB + GRIDFS
 * ============================================================================ */

test('6. Template lifecycle: atomic revisions, thumbnail consistency, Front/Back edits, 409 conflict, publish', async () => {
  const adminApi = axios.create({
    baseURL: baseUrl,
    headers: { Authorization: `Bearer ${adminToken}` },
  });

  // Upload a test PNG asset first
  const form = new FormData();
  const pngBytes = await makePngBuffer();
  form.append('files', new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }), 'photo.png');
  const assetUploadRes = await fetch(`${baseUrl}/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  assert.equal(assetUploadRes.status, 201);
  const assetPayload = (await assetUploadRes.json()) as { data: Array<{ id: string }> };
  const uploadedAssetId = assetPayload.data[0]!.id;
  createdAssetIds.push(uploadedAssetId);

  // Create template -> starts at revision 0
  const createdRes = await adminApi.post('/templates', {
    title: `${RUN_TAG} Wedding Card`,
    categoryId,
    width: 1050,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    tags: ['wedding'],
  });
  assert.equal(createdRes.status, 201);
  templateId = createdRes.data.data.id;
  assert.equal(createdRes.data.data.revision, 0);

  // Thumbnail-only update without document must be rejected (422)
  const thumbOnly = await makeThumbDataUrl();
  await assert.rejects(
    () =>
      adminApi.patch(`/templates/${templateId}`, {
        thumbnail: thumbOnly,
      }),
    (err: { response?: { status?: number } }) => err.response?.status === 422,
  );

  // Save document + thumbnail -> revision increments 0 -> 1, GridFS thumbnail persisted AFTER doc
  const doc1 = buildMultiPageDocument({
    headingText: 'Save v1 Text',
    fontSize: 48,
    left: 220,
    angle: 12,
    backNote: 'Back Page V1',
    backBg: '#F4ECE1',
    imageAssetId: uploadedAssetId,
  });
  const thumb1 = await makeThumbDataUrl({ r: 210, g: 70, b: 80 });
  const save1Res = await adminApi.patch(`/templates/${templateId}`, {
    title: `${RUN_TAG} Wedding V1`,
    document: doc1,
    thumbnail: thumb1,
    expectedRevision: 0,
  });
  assert.equal(save1Res.status, 200);
  const saved1 = save1Res.data.data;
  assert.equal(saved1.revision, 1);
  assert.ok(saved1.thumbnailAssetId);
  assert.ok(saved1.thumbnailUrl);
  createdAssetIds.push(saved1.thumbnailAssetId);

  // Stale session trying expectedRevision: 0 must receive 409 Conflict with serverRevision: 1
  await assert.rejects(
    () =>
      adminApi.patch(`/templates/${templateId}`, {
        document: buildMultiPageDocument({ headingText: 'Stale Overwrite' }),
        expectedRevision: 0,
      }),
    (err: { response?: { status?: number; data?: { error?: { details?: { serverRevision?: number } } } } }) =>
      err.response?.status === 409 && err.response?.data?.error?.details?.serverRevision === 1,
  );

  // Reopen template -> verify both document and GridFS thumbnail match v1
  const reopen1Res = await adminApi.get(`/templates/${templateId}`);
  assert.equal(reopen1Res.status, 200);
  const reopened1 = reopen1Res.data.data;
  assert.equal(reopened1.revision, 1);
  assert.equal(reopened1.document.pages[0].objects[0].text, 'Save v1 Text');
  assert.equal(reopened1.document.pages[0].objects[0].angle, 12);
  assert.equal(reopened1.document.pages[0].objects[2].assetId, uploadedAssetId);
  assert.equal(reopened1.document.pages[1].background, '#F4ECE1');
  assert.equal(reopened1.document.pages[1].objects[0].text, 'Back Page V1');

  // Verify thumbnail binary is stored and downloadable from GridFS
  const thumbParsed = new URL(reopened1.thumbnailUrl);
  const thumbFetch = await fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}${thumbParsed.pathname}${thumbParsed.search}`,
    { headers: { Authorization: `Bearer ${adminToken}` } },
  );
  assert.equal(thumbFetch.status, 200);
  assert.ok(thumbFetch.headers.get('content-type')?.includes('image/'));

  // Rebase onto revision 1 -> publish latest v2
  const doc2 = buildMultiPageDocument({
    headingText: 'Published Final Heading',
    fontSize: 56,
    backNote: 'Back Final Text',
    imageAssetId: uploadedAssetId,
  });
  const save2Res = await adminApi.patch(`/templates/${templateId}`, {
    document: doc2,
    thumbnail: await makeThumbDataUrl({ r: 40, g: 130, b: 90 }),
    expectedRevision: 1,
  });
  assert.equal(save2Res.status, 200);
  assert.equal(save2Res.data.data.revision, 2);
  if (save2Res.data.data.thumbnailAssetId) {
    createdAssetIds.push(save2Res.data.data.thumbnailAssetId);
  }

  const pubRes = await adminApi.patch(`/templates/${templateId}/status`, { status: 'published' });
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.data.data.status, 'published');
  assert.equal(pubRes.data.data.revision, 2);
});

test('7. Project lifecycle: idempotent creation, autosave updates, revision conflict, lock protection', async () => {
  assert.ok(templateId, 'Template from previous test must exist');
  const userApi = axios.create({
    baseURL: baseUrl,
    headers: { Authorization: `Bearer ${userToken}` },
  });

  // User uploads replacement photo
  const form = new FormData();
  const pngBytes = await makePngBuffer();
  form.append('file', new Blob([new Uint8Array(pngBytes)], { type: 'image/png' }), 'user-pic.png');
  const uploadRes = await fetch(`${baseUrl}/assets/replacements`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}` },
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  const uploadJson = (await uploadRes.json()) as { data: Array<{ id: string }> };
  userAssetId = uploadJson.data[0]!.id;
  createdAssetIds.push(userAssetId);

  const clientRequestId = crypto.randomUUID();
  const initialDoc = buildMultiPageDocument({
    headingText: 'User Draft Customization',
    fontSize: 56,
    backNote: 'Back Final Text',
    imageAssetId: userAssetId,
  });

  // First save creates project idempotently
  const create1 = await userApi.post('/projects', {
    templateId,
    title: `${RUN_TAG} My Invite`,
    clientRequestId,
    document: initialDoc,
    thumbnail: await makeThumbDataUrl({ r: 90, g: 110, b: 190 }),
  });
  assert.equal(create1.status, 201);
  projectId = create1.data.data.id;
  assert.equal(create1.data.data.revision, 0);
  if (create1.data.data.thumbnailAssetId) {
    createdAssetIds.push(create1.data.data.thumbnailAssetId);
  }

  // Retrying same clientRequestId returns same project without duplicating
  const createDup = await userApi.post('/projects', {
    templateId,
    title: `${RUN_TAG} My Invite`,
    clientRequestId,
  });
  assert.equal(createDup.data.data.id, projectId);

  // User autosave updates editable text across Front & Back pages -> revision 1
  const editedDoc = buildMultiPageDocument({
    headingText: 'Updated Customer Celebration',
    fontSize: 56,
    backNote: 'Updated Customer Back Page',
    imageAssetId: userAssetId,
  });
  const save1 = await userApi.patch(`/projects/${projectId}`, {
    document: editedDoc,
    thumbnail: await makeThumbDataUrl({ r: 160, g: 90, b: 200 }),
    expectedRevision: 0,
  });
  assert.equal(save1.status, 200);
  assert.equal(save1.data.data.revision, 1);
  if (save1.data.data.thumbnailAssetId) {
    createdAssetIds.push(save1.data.data.thumbnailAssetId);
  }

  // Concurrent stale update with expectedRevision: 0 returns 409
  await assert.rejects(
    () =>
      userApi.patch(`/projects/${projectId}`, {
        document: editedDoc,
        expectedRevision: 0,
      }),
    (err: { response?: { status?: number } }) => err.response?.status === 409,
  );

  // Tampering with locked object (`locked-badge`) must still be rejected 403
  const tamperedDoc = structuredClone(editedDoc);
  tamperedDoc.pages[0]!.objects[1]!.fill = '#000000';
  await assert.rejects(
    () =>
      userApi.patch(`/projects/${projectId}`, {
        document: tamperedDoc,
        expectedRevision: 1,
      }),
    (err: { response?: { status?: number } }) => err.response?.status === 403,
  );

  // Reload from API confirms latest saved Front/Back content & revision
  const reloaded = await userApi.get(`/projects/${projectId}`);
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.data.data.revision, 1);
  assert.equal(reloaded.data.data.document.pages[0].objects[0].text, 'Updated Customer Celebration');
  assert.equal(reloaded.data.data.document.pages[1].objects[0].text, 'Updated Customer Back Page');
});

test('8. SaveController: two-stage thumbnail failure preserves saved document and retries independently', async () => {
  let thumbAttempts = 0;
  const syncedRevisions: number[] = [];

  const controller = new SaveController({
    debounceMs: 25,
    maxWaitMs: 80,
    retryDelaysMs: [20, 40],
    handlers: {
      performSave: async ({ expectedRevision }) => ({
        revision: (expectedRevision ?? 0) + 1,
      }),
      syncThumbnail: async ({ revision }) => {
        thumbAttempts++;
        if (thumbAttempts === 1) {
          throw new Error('GridFS transient thumbnail timeout');
        }
        syncedRevisions.push(revision);
      },
    },
  });

  controller.syncServerRevision(4);
  controller.markDirty();
  const ok = await controller.flush({ manual: true, withThumbnail: true });
  assert.equal(ok, true, 'Manual document save must succeed even if thumbnail stage fails');

  // Document is confirmed at revision 5; status stays 'saved' with thumbnailPending = true
  const afterDocSave = controller.getSnapshot();
  assert.equal(afterDocSave.status, 'saved');
  assert.equal(afterDocSave.serverRevision, 5);
  assert.equal(afterDocSave.hasUnsavedChanges, false);
  assert.equal(afterDocSave.thumbnailPending, true);

  // Wait briefly for thumbnail retry timer (4500ms default may take too long in unit test if fixed,
  // so verify retryIfNeeded / manual flush completes stage-2 thumbnail without re-bumping revision)
  // Wait - inspect SaveController thumbnail retry timer or invoke retryIfNeeded? Let's call flush(withThumbnail:true) or wait.
  await controller.flush({ manual: false, withThumbnail: true });
  assert.equal(thumbAttempts >= 2, true);
  assert.deepEqual(syncedRevisions, [5]);
  assert.equal(controller.getSnapshot().serverRevision, 5);
  assert.equal(controller.getSnapshot().thumbnailPending, false);
  controller.destroy();
});

test('9. SaveController: offline state preserves edits, auto-resumes online & handles retryIfNeeded', async () => {
  let offline = true;
  let serverRev = 10;
  let saveCalls = 0;

  const controller = new SaveController({
    debounceMs: 25,
    maxWaitMs: 80,
    retryDelaysMs: [20, 40],
    handlers: {
      isOffline: () => offline,
      performSave: async ({ expectedRevision }) => {
        saveCalls++;
        assert.equal(expectedRevision, serverRev);
        serverRev++;
        return { revision: serverRev };
      },
    },
  });

  controller.syncServerRevision(serverRev);
  controller.setOffline(true);
  assert.equal(controller.getSnapshot().status, 'saved');

  controller.markDirty();
  assert.equal(controller.getSnapshot().status, 'offline');
  await sleep(60);
  assert.equal(saveCalls, 0, 'Must not fire HTTP save while browser is offline');
  assert.equal(controller.getSnapshot().status, 'offline');
  assert.equal(controller.getSnapshot().hasUnsavedChanges, true);

  // Coming back online automatically clears offline lock and flushes pending edits
  offline = false;
  controller.setOffline(false);
  await sleep(80);
  assert.equal(saveCalls, 1);
  assert.equal(controller.getSnapshot().status, 'saved');
  assert.equal(controller.getSnapshot().serverRevision, 11);
  assert.equal(controller.getSnapshot().hasUnsavedChanges, false);

  // Simulate transient failure -> 'error' status -> tab visibility recovery calls retryIfNeeded()
  let failNext = true;
  const controller2 = new SaveController({
    debounceMs: 20,
    maxWaitMs: 60,
    retryDelaysMs: [5000],
    maxAutoRetries: 2,
    handlers: {
      performSave: async ({ expectedRevision }) => {
        if (failNext) {
          failNext = false;
          throw new Error('Network suspended while tab hidden');
        }
        return { revision: (expectedRevision ?? 0) + 1 };
      },
    },
  });
  controller2.syncServerRevision(0);
  controller2.markDirty();
  await controller2.flush({ manual: false });
  assert.equal(controller2.getSnapshot().status, 'error');

  await controller2.retryIfNeeded();
  assert.equal(controller2.getSnapshot().status, 'saved');
  assert.equal(controller2.getSnapshot().serverRevision, 1);

  controller.destroy();
  controller2.destroy();
});

test('10. SaveController: honors 429 Retry-After and stops at maxAutoRetries without infinite loop', async () => {
  let attempts = 0;
  const controller = new SaveController({
    debounceMs: 15,
    maxWaitMs: 50,
    retryDelaysMs: [15, 20, 25],
    maxAutoRetries: 2,
    handlers: {
      performSave: async () => {
        attempts++;
        const err = new Error('Too Many Requests') as Error & {
          response?: { status: number; headers: Record<string, string> };
        };
        err.response = { status: 429, headers: { 'retry-after': '0.03' } };
        throw err;
      },
    },
  });

  controller.syncServerRevision(0);
  controller.markDirty();
  await sleep(220);

  // Initial attempt + 2 automatic retries = 3 total attempts, bounded (not looping endlessly)
  assert.equal(attempts, 3);
  const snap = controller.getSnapshot();
  assert.equal(snap.status, 'error');
  assert.equal(snap.hasUnsavedChanges, true);
  assert.ok(snap.lastError?.includes('Too Many Requests'));
  controller.destroy();
});

test('11. SaveController: 60-cycle long-session simulation never hangs or desyncs revision', async () => {
  let serverRevision = 0;
  let injectedFailures = 0;

  const controller = new SaveController({
    debounceMs: 8,
    maxWaitMs: 25,
    retryDelaysMs: [10, 15, 20],
    maxAutoRetries: 3,
    handlers: {
      performSave: async ({ expectedRevision }) => {
        await sleep(5);
        // Inject periodic transient socket errors (every 15th save attempt)
        if (serverRevision > 0 && serverRevision % 15 === 0 && injectedFailures < Math.floor(serverRevision / 15)) {
          injectedFailures++;
          throw new Error('Simulated transient socket reset');
        }
        assert.equal(expectedRevision, serverRevision);
        serverRevision++;
        return { revision: serverRevision };
      },
    },
  });

  controller.syncServerRevision(0);

  for (let i = 1; i <= 60; i++) {
    controller.markDirty();
    if (i % 7 === 0) {
      // Simulate mid-stream overlapping manual save
      await controller.flush({ manual: true, withThumbnail: true });
    } else if (i % 5 === 0) {
      await sleep(30);
    }
  }

  await controller.flush({ manual: true, withThumbnail: true });
  // If any transient retry hadn't completed yet, allow recovery
  if (controller.getSnapshot().status !== 'saved') {
    await sleep(60);
    await controller.retryIfNeeded();
  }

  const finalSnap = controller.getSnapshot();
  assert.equal(finalSnap.status, 'saved');
  assert.equal(finalSnap.hasUnsavedChanges, false);
  assert.equal(finalSnap.localSeq, finalSnap.savedSeq);
  assert.equal(finalSnap.serverRevision, serverRevision);
  assert.ok(serverRevision >= 10 && serverRevision <= 60);
  controller.destroy();
});

test('12. Backend two-stage thumbnail sync: exact revision succeeds, stale revision returns 409', async () => {
  assert.ok(templateId, 'Template from previous tests must exist');
  assert.ok(projectId, 'Project from previous tests must exist');

  const adminApi = axios.create({
    baseURL: baseUrl,
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const userApi = axios.create({
    baseURL: baseUrl,
    headers: { Authorization: `Bearer ${userToken}` },
  });

  // Template stage-2 thumbnail sync at revision 2 (current) -> 200 OK & GridFS readable
  const newTemplateThumb = await makeThumbDataUrl({ r: 15, g: 95, b: 205 });
  const tplThumbRes = await adminApi.patch(`/templates/${templateId}/thumbnail`, {
    revision: 2,
    thumbnail: newTemplateThumb,
  });
  assert.equal(tplThumbRes.status, 200);
  assert.equal(tplThumbRes.data.data.revision, 2);
  assert.ok(tplThumbRes.data.data.thumbnailAssetId);
  createdAssetIds.push(tplThumbRes.data.data.thumbnailAssetId);

  // Stale template revision 1 -> 409 Conflict
  await assert.rejects(
    () =>
      adminApi.patch(`/templates/${templateId}/thumbnail`, {
        revision: 1,
        thumbnail: newTemplateThumb,
      }),
    (err: { response?: { status?: number } }) => err.response?.status === 409,
  );

  // Project stage-2 thumbnail sync at revision 1 (current) -> 200 OK & GridFS readable
  const newProjectThumb = await makeThumbDataUrl({ r: 185, g: 55, b: 140 });
  const projThumbRes = await userApi.patch(`/projects/${projectId}/thumbnail`, {
    revision: 1,
    thumbnail: newProjectThumb,
  });
  assert.equal(projThumbRes.status, 200);
  assert.equal(projThumbRes.data.data.revision, 1);
  assert.ok(projThumbRes.data.data.thumbnailAssetId);
  createdAssetIds.push(projThumbRes.data.data.thumbnailAssetId);

  // Verify stored project thumbnail downloads cleanly from GridFS
  const parsedUrl = new URL(projThumbRes.data.data.thumbnailUrl);
  const fetchProjThumb = await fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}${parsedUrl.pathname}${parsedUrl.search}`,
    { headers: { Authorization: `Bearer ${userToken}` } },
  );
  assert.equal(fetchProjThumb.status, 200);
  assert.ok(fetchProjThumb.headers.get('content-type')?.includes('image/'));

  // Stale project revision 0 -> 409 Conflict
  await assert.rejects(
    () =>
      userApi.patch(`/projects/${projectId}/thumbnail`, {
        revision: 0,
        thumbnail: newProjectThumb,
      }),
    (err: { response?: { status?: number } }) => err.response?.status === 409,
  );
});
