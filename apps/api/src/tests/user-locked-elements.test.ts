/**
 * FILE PURPOSE:
 * Automated reproduction tests for User Editor locked-element canonical validation,
 * Fabric.js key-reordering & runtime-field normalization safety, editable field
 * updates (`hollow oi`), template/project isolation, and long-session persistence.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createApp } from '../app';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { env } from '../config/env';
import { RefreshSessionModel } from '../modules/auth/session.model';
import { CategoryModel } from '../modules/categories/category.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { UserModel } from '../modules/users/user.model';
import type { AuthTokens, DesignDocument } from '@roohae/shared';
import { createApiClient } from '../../../../packages/ui/src/lib/api';
import { SaveController } from '../../../../packages/ui/src/lib/save-controller';

const RUN_TAG = `locked_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: http.Server;
let apiOrigin = '';
let adminId = '';
let userId = '';
let userEmail = '';
let categoryId = '';
let templateId = '';
let projectId = '';

const templateDoc: DesignDocument = {
  version: 1,
  width: 1050,
  height: 600,
  pages: [
    {
      id: 'page-front',
      name: 'Page 1 Front',
      background: '#FFFFFF',
      objects: [
        {
          id: 'locked-brand-title',
          type: 'textbox',
          name: 'Brand Title',
          editable: false,
          locked: false,
          hidden: false,
          left: 100,
          top: 60,
          width: 400,
          height: 60,
          scaleX: 1,
          scaleY: 1,
          angle: 0,
          opacity: 1,
          text: 'Roohae Official',
          fontFamily: 'Playfair Display',
          fontSize: 36,
          fill: '#1F1F1F',
        },
        {
          id: 'editable-heading',
          type: 'textbox',
          name: 'Heading',
          editable: true,
          locked: false,
          hidden: false,
          left: 120,
          top: 180,
          width: 600,
          height: 80,
          scaleX: 1,
          scaleY: 1,
          angle: 0,
          opacity: 1,
          text: 'Original Heading',
          fontFamily: 'Inter',
          fontSize: 44,
          fill: '#1F1F1F',
        },
        {
          id: 'editable-subtitle',
          type: 'textbox',
          name: 'Subheading',
          editable: true,
          locked: false,
          hidden: false,
          left: 120,
          top: 290,
          width: 600,
          height: 60,
          scaleX: 1,
          scaleY: 1,
          angle: 0,
          opacity: 1,
          text: 'Original Subtitle',
          fontFamily: 'Inter',
          fontSize: 24,
          fill: '#4A4A4A',
        },
      ],
    },
  ],
};

async function loginUser() {
  const res = await fetch(`${apiOrigin}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Roohae-Scope': 'user' },
    body: JSON.stringify({ email: userEmail, password: 'Password123!' }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { data: { accessToken: string; refreshToken: string } };
  return { accessToken: json.data.accessToken, refreshToken: json.data.refreshToken };
}

before(async () => {
  await connectDatabase();
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  apiOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const hash = await bcrypt.hash('Password123!', 10);
  const admin = await UserModel.create({
    name: 'Lock Admin',
    email: `${RUN_TAG}_admin@test.local`,
    passwordHash: hash,
    role: 'admin',
    permissions: ['*'],
    isActive: true,
  });
  adminId = admin.id;

  userEmail = `${RUN_TAG}_user@test.local`;
  const user = await UserModel.create({
    name: 'Lock User',
    email: userEmail,
    passwordHash: hash,
    role: 'user',
    permissions: [],
    isActive: true,
  });
  userId = user.id;

  const cat = await CategoryModel.create({
    name: `${RUN_TAG} Category`,
    slug: `${RUN_TAG}-cat`,
    width: 1050,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    createdBy: admin._id,
  });
  categoryId = cat.id;

  const tpl = await TemplateModel.create({
    title: `${RUN_TAG} Javix Sample`,
    slug: `${RUN_TAG}-javix-sample`,
    categoryId: cat._id,
    width: 1050,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    status: 'published',
    revision: 5,
    createdBy: admin._id,
    document: structuredClone(templateDoc),
  });
  templateId = tpl.id;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
  if (projectId) await ProjectModel.deleteOne({ _id: projectId }).catch(() => {});
  if (templateId) await TemplateModel.deleteOne({ _id: templateId }).catch(() => {});
  if (categoryId) await CategoryModel.deleteOne({ _id: categoryId }).catch(() => {});
  await RefreshSessionModel.deleteMany({ userId: { $in: [adminId, userId] } }).catch(() => {});
  await UserModel.deleteMany({ _id: { $in: [adminId, userId] } }).catch(() => {});
  await disconnectDatabase();
});

test('Test A & B: Legitimate Heading edit ("hollow oi") succeeds even with Fabric key-reordering & runtime defaults, preserving locked objects', async () => {
  let tokens: AuthTokens | null = await loginUser();
  const userClient = createApiClient(apiOrigin, {
    scope: 'user',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onSessionExpired: () => assert.fail('Unexpected session expiry'),
  });

  // Simulate Fabric.js re-serialization of the locked object (reordered keys + runtime defaults)
  const docWithFabricReserializedLocked = structuredClone(templateDoc);
  const locked = docWithFabricReserializedLocked.pages[0]!.objects[0] as Record<string, unknown>;
  docWithFabricReserializedLocked.pages[0]!.objects[0] = {
    type: locked.type,
    version: '6.7.1',
    left: locked.left,
    top: locked.top,
    width: locked.width,
    height: locked.height,
    scaleX: 1,
    scaleY: 1,
    angle: 0,
    opacity: 1,
    fill: locked.fill,
    text: locked.text,
    fontFamily: locked.fontFamily,
    fontSize: locked.fontSize,
    styles: [],
    stroke: null,
    selectable: false,
    evented: false,
    id: locked.id,
    name: locked.name,
    locked: false,
    hidden: false,
    editable: false,
  } as unknown as DesignDocument['pages'][0]['objects'][0];

  // User modifies editable Heading -> "hollow oi"
  docWithFabricReserializedLocked.pages[0]!.objects[1]!.text = 'hollow oi';

  const createRes = await userClient.post('/projects', {
    templateId,
    title: `${RUN_TAG} User Copy`,
    document: docWithFabricReserializedLocked,
  });
  assert.equal(createRes.status, 201);
  projectId = createRes.data.data.id;
  assert.equal(createRes.data.data.document.pages[0].objects[1].text, 'hollow oi');

  // Verify locked element in MongoDB stays identical to template (no Fabric runtime noise leaked)
  const dbProject = await ProjectModel.findById(projectId).lean();
  assert.ok(dbProject);
  assert.deepEqual(dbProject.document.pages[0]!.objects[0], templateDoc.pages[0]!.objects[0]);
});

test('Test C: Tampering with locked element content or position is rejected 403 and never persisted', async () => {
  let tokens: AuthTokens | null = await loginUser();
  const userClient = createApiClient(apiOrigin, {
    scope: 'user',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onSessionExpired: () => {},
  });

  const tampered = structuredClone(templateDoc);
  tampered.pages[0]!.objects[0]!.text = 'Hacked Brand';
  tampered.pages[0]!.objects[0]!.left = 999;

  await assert.rejects(
    () =>
      userClient.patch(`/projects/${projectId}`, {
        document: tampered,
        expectedRevision: 0,
      }),
    (err: { response?: { status?: number; data?: { error?: { message?: string } } } }) =>
      err.response?.status === 403 &&
      Boolean(err.response?.data?.error?.message?.includes('locked elements')) &&
      Boolean(err.response?.data?.error?.message?.includes('text')),
  );

  // Confirm DB was untouched
  const reloaded = await userClient.get(`/projects/${projectId}`);
  assert.equal(reloaded.data.data.revision, 0);
  assert.equal(reloaded.data.data.document.pages[0].objects[0].text, 'Roohae Official');
  assert.equal(reloaded.data.data.document.pages[0].objects[1].text, 'hollow oi');
});

test('Test D, E & F: Mixed editable fields, 5-min token expiry + reopen, and template isolation', async () => {
  let tokens: AuthTokens | null = await loginUser();
  const userClient = createApiClient(apiOrigin, {
    scope: 'user',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onSessionExpired: () => assert.fail('Session should refresh cleanly'),
  });

  // Update multiple editable fields with expired access token (simulating 5m+ session)
  const expiredAccess = jwt.sign(
    { sub: userId, email: userEmail, role: 'user', permissions: [], type: 'access' },
    env.JWT_ACCESS_SECRET,
    { expiresIn: -120 },
  );
  tokens = { accessToken: expiredAccess, refreshToken: tokens!.refreshToken };

  const mixedDoc = structuredClone(templateDoc);
  mixedDoc.pages[0]!.objects[1]!.text = 'hollow oi v2';
  mixedDoc.pages[0]!.objects[2]!.text = 'Updated Subtitle';

  const ctrl = new SaveController({
    documentId: projectId,
    documentType: 'project',
    debounceMs: 20,
    maxWaitMs: 60,
    handlers: {
      performSave: async ({ expectedRevision }) => {
        const res = await userClient.patch(`/projects/${projectId}`, {
          document: mixedDoc,
          expectedRevision,
        });
        return { revision: res.data.data.revision, updatedAt: res.data.data.updatedAt };
      },
    },
  });
  ctrl.syncServerRevision(0);
  ctrl.markDirty();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && ctrl.getSnapshot().status !== 'saved') {
    await sleep(30);
  }
  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(ctrl.getSnapshot().serverRevision, 1);
  ctrl.destroy();

  // Leave and reopen project -> manual Save works & persists
  const reopened = await userClient.get(`/projects/${projectId}`);
  assert.equal(reopened.data.data.revision, 1);
  assert.equal(reopened.data.data.document.pages[0].objects[1].text, 'hollow oi v2');
  assert.equal(reopened.data.data.document.pages[0].objects[2].text, 'Updated Subtitle');

  // Test F: Original published template remained completely isolated and unmodified
  const dbTpl = await TemplateModel.findById(templateId).lean();
  assert.equal(dbTpl?.revision, 5);
  assert.equal(dbTpl?.document.pages[0]?.objects[1]?.text, 'Original Heading');
});

test('Test G: Legacy migrated project without sourceTemplateVersionId saves editable heading ("hollow boib") and still rejects locked-element edits', async () => {
  let tokens: AuthTokens | null = await loginUser();
  const userClient = createApiClient(apiOrigin, {
    scope: 'user',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onSessionExpired: () => assert.fail('Session should not expire'),
  });
  const twoPageDoc = structuredClone(templateDoc);
  twoPageDoc.pages.push({
    id: 'page-back',
    name: 'Page 2 Back',
    background: '#FFFFFF',
    objects: [],
  });
  const legacyPrj = await ProjectModel.create({
    title: `Legacy Javix ${RUN_TAG}`,
    userId,
    templateId,
    isUserCustomized: true,
    isDetachedFromTemplate: true,
    hasUserSavedChanges: true,
    width: 1050,
    height: 600,
    unit: 'px',
    document: twoPageDoc,
    lastEditedAt: new Date(),
  });

  try {
    const editedDoc = structuredClone(twoPageDoc);
    editedDoc.pages[0]!.objects[1]!.text = 'hollow boib';
    const saveOk = await userClient.patch(`/projects/${legacyPrj.id}`, {
      document: editedDoc,
      expectedRevision: 0,
    });
    assert.equal(saveOk.status, 200);
    assert.equal(saveOk.data.data.document.pages[0].objects[1].text, 'hollow boib');

    const tamperedDoc = structuredClone(editedDoc);
    tamperedDoc.pages[0]!.objects[0]!.text = 'TAMPERED BRAND';
    await assert.rejects(
      () =>
        userClient.patch(`/projects/${legacyPrj.id}`, {
          document: tamperedDoc,
          expectedRevision: saveOk.data.data.revision,
        }),
      (err: any) => err?.response?.status === 403,
    );
  } finally {
    await ProjectModel.deleteOne({ _id: legacyPrj._id }).exec();
  }
});
