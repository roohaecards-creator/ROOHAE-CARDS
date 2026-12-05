/**
 * FILE PURPOSE:
 * Automated integration tests verifying card thumbnail retrieval for published templates,
 * draft templates, projects, newly created/updated records, simulated API restarts, and
 * exact DesignDocument consistency when opening each card.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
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
import type { AuthTokens, DesignDocument } from '@roohae/shared';
import {
  createApiClient,
  createAuthenticatedImageFetcher,
  resolveGridFsAssetUrl,
} from '../../../../packages/ui/src/lib/api';

const RUN_TAG = `thumb_cards_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

let server: http.Server;
let apiOrigin = '';
let baseUrl = '';
let adminId = '';
let adminToken = '';
let userId = '';
let userToken = '';
let categoryId = '';

const createdTemplateIds: string[] = [];
const createdProjectIds: string[] = [];
const createdAssetIds: string[] = [];

async function makeThumbDataUrl(color: { r: number; g: number; b: number }): Promise<string> {
  const buf = await sharp({
    create: { width: 120, height: 90, channels: 3, background: color },
  })
    .jpeg({ quality: 82 })
    .toBuffer();
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function makeDoc(heading: string): DesignDocument {
  return {
    version: 1,
    width: 1050,
    height: 600,
    pages: [
      {
        id: 'front',
        name: 'Front',
        background: '#FFFFFF',
        objects: [
          {
            id: 'h1',
            type: 'textbox',
            name: 'Heading',
            editable: true,
            locked: false,
            hidden: false,
            left: 120,
            top: 120,
            width: 500,
            height: 80,
            scaleX: 1,
            scaleY: 1,
            angle: 0,
            opacity: 1,
            text: heading,
            fontFamily: 'Inter',
            fontSize: 40,
            fill: '#1F1F1F',
          },
        ],
      },
    ],
  };
}

async function startTestServer(): Promise<void> {
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address() as AddressInfo;
  apiOrigin = `http://127.0.0.1:${addr.port}`;
  baseUrl = `${apiOrigin}/api/v1`;
}

async function stopTestServer(): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

before(async () => {
  await connectDatabase();
  await startTestServer();

  const admin = await UserModel.create({
    name: 'Thumb Admin',
    email: `${RUN_TAG}_admin@test.local`,
    passwordHash: 'Password123!',
    role: 'admin',
    permissions: ['*'],
    isActive: true,
  });
  adminId = admin.id;
  adminToken = signAccessToken(admin.id, admin.email, 'admin', ['*']);

  const user = await UserModel.create({
    name: 'Thumb User',
    email: `${RUN_TAG}_user@test.local`,
    passwordHash: 'Password123!',
    role: 'user',
    permissions: [],
    isActive: true,
  });
  userId = user.id;
  userToken = signAccessToken(user.id, user.email, 'user', []);

  const cat = await CategoryModel.create({
    name: `${RUN_TAG} Category`,
    slug: `${RUN_TAG}-category`,
    width: 1050,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    createdBy: admin._id,
  });
  categoryId = cat.id;
});

after(async () => {
  await stopTestServer();
  const storage = getStorage();

  for (const id of createdProjectIds) {
    await ProjectModel.deleteOne({ _id: id }).catch(() => {});
  }
  for (const id of createdTemplateIds) {
    await TemplateModel.deleteOne({ _id: id }).catch(() => {});
  }
  for (const assetId of createdAssetIds) {
    const asset = await AssetModel.findById(assetId).lean();
    if (asset?.gridFsFileId) await storage.deleteById(asset.gridFsFileId).catch(() => {});
    for (const v of asset?.variants ?? []) {
      if (v.gridFsFileId) await storage.deleteById(v.gridFsFileId).catch(() => {});
    }
    await AssetModel.deleteOne({ _id: assetId }).catch(() => {});
  }
  if (categoryId) await CategoryModel.deleteOne({ _id: categoryId }).catch(() => {});
  await UserModel.deleteMany({ _id: { $in: [adminId, userId] } }).catch(() => {});
  await disconnectDatabase();
});

test('1. Published card (1st) + Draft cards (2nd & 3rd) all return loadable GridFS thumbnails and exact saved documents', async () => {
  let adminTokens: AuthTokens | null = { accessToken: adminToken, refreshToken: '' };
  const adminClient = createApiClient(apiOrigin, {
    scope: 'admin',
    getTokens: () => adminTokens,
    setTokens: (t) => { adminTokens = t; },
    onSessionExpired: () => {},
  });
  const fetchBlob = createAuthenticatedImageFetcher(adminClient, apiOrigin);

  const specs = [
    { title: `${RUN_TAG} Card 1 Published`, status: 'published' as const, color: { r: 100, g: 140, b: 200 }, heading: 'Published Design V1' },
    { title: `${RUN_TAG} Card 2 Draft`, status: 'draft' as const, color: { r: 210, g: 110, b: 90 }, heading: 'Draft Card Two' },
    { title: `${RUN_TAG} Card 3 Draft`, status: 'draft' as const, color: { r: 80, g: 170, b: 120 }, heading: 'Draft Card Three' },
  ];

  for (const spec of specs) {
    const createRes = await adminClient.post('/templates', {
      title: spec.title,
      categoryId,
      width: 1050,
      height: 600,
      unit: 'px',
      orientation: 'landscape',
    });
    assert.equal(createRes.status, 201);
    const tplId = createRes.data.data.id as string;
    createdTemplateIds.push(tplId);

    const saveRes = await adminClient.patch(`/templates/${tplId}`, {
      document: makeDoc(spec.heading),
      thumbnail: await makeThumbDataUrl(spec.color),
      expectedRevision: 0,
    });
    assert.equal(saveRes.status, 200);
    if (saveRes.data.data.thumbnailAssetId) {
      createdAssetIds.push(saveRes.data.data.thumbnailAssetId);
    }

    if (spec.status === 'published') {
      await adminClient.patch(`/templates/${tplId}/status`, { status: 'published' });
    }
  }

  // Listing endpoint returns loadable thumbnailUrl for ALL 3 cards (published AND draft)
  const listRes = await adminClient.get(`/templates?search=${encodeURIComponent(RUN_TAG)}`);
  assert.equal(listRes.status, 200);
  const items = listRes.data.data as Array<{
    id: string;
    title: string;
    status: string;
    thumbnailAssetId: string;
    thumbnailUrl: string;
  }>;
  assert.equal(items.length, 3);

  for (const spec of specs) {
    const card = items.find((i) => i.title === spec.title)!;
    assert.ok(card.thumbnailAssetId);
    assert.ok(card.thumbnailUrl);

    // 1) Direct URL returned by API (with media token for draft cards) loads 200 OK
    const parsed = new URL(card.thumbnailUrl);
    const directRes = await fetch(`${apiOrigin}${parsed.pathname}${parsed.search}`);
    assert.equal(directRes.status, 200, `${spec.title} direct thumbnailUrl must return 200 OK`);
    assert.ok(directRes.headers.get('content-type')?.startsWith('image/'));

    // 2) Authenticated GridFsThumbnail fetcher (Bearer auth, normalized origin) loads valid Blob
    const normalizedUrl = resolveGridFsAssetUrl(apiOrigin, card.thumbnailAssetId, 'thumbnail');
    const blob = await fetchBlob(normalizedUrl);
    assert.ok(blob.size > 0);
    assert.ok(blob.type.startsWith('image/'));

    // 3) Opening the card loads its exact saved DesignDocument
    const opened = await adminClient.get(`/templates/${card.id}`);
    assert.equal(opened.data.data.document.pages[0].objects[0].text, spec.heading);
  }
});

test('2. Newly created & updated projects, API restart persistence, and missing thumbnail fallback safety', async () => {
  const publishedTemplateId = createdTemplateIds[0]!;
  let userTokens: AuthTokens | null = { accessToken: userToken, refreshToken: '' };
  const userClient = createApiClient(apiOrigin, {
    scope: 'user',
    getTokens: () => userTokens,
    setTokens: (t) => { userTokens = t; },
    onSessionExpired: () => {},
  });

  // Create project from published template with initial thumbnail
  const createPrjRes = await userClient.post('/projects', {
    templateId: publishedTemplateId,
    title: `${RUN_TAG} User Project`,
    document: makeDoc('Customer Initial Heading'),
    thumbnail: await makeThumbDataUrl({ r: 60, g: 90, b: 180 }),
  });
  assert.equal(createPrjRes.status, 201);
  const projectId = createPrjRes.data.data.id as string;
  createdProjectIds.push(projectId);
  if (createPrjRes.data.data.thumbnailAssetId) {
    createdAssetIds.push(createPrjRes.data.data.thumbnailAssetId);
  }

  // Update project document + sync stage-2 thumbnail for revision 1
  const updatePrjRes = await userClient.patch(`/projects/${projectId}`, {
    document: makeDoc('Customer Updated Heading'),
    expectedRevision: 0,
  });
  assert.equal(updatePrjRes.status, 200);
  const thumbSyncRes = await userClient.patch(`/projects/${projectId}/thumbnail`, {
    revision: 1,
    thumbnail: await makeThumbDataUrl({ r: 240, g: 160, b: 40 }),
  });
  assert.equal(thumbSyncRes.status, 200);
  if (thumbSyncRes.data.data.thumbnailAssetId) {
    createdAssetIds.push(thumbSyncRes.data.data.thumbnailAssetId);
  }

  // Simulate API server restart (tear down and recreate Express app on new port)
  await stopTestServer();
  await startTestServer();

  // Re-create client pointing to restarted server origin
  const restartedUserClient = createApiClient(apiOrigin, {
    scope: 'user',
    getTokens: () => userTokens,
    setTokens: (t) => { userTokens = t; },
    onSessionExpired: () => {},
  });
  const fetchUserBlob = createAuthenticatedImageFetcher(restartedUserClient, apiOrigin);

  const listPrj = await restartedUserClient.get('/projects');
  const prjCard = (listPrj.data.data as Array<{ id: string; thumbnailAssetId: string; thumbnailUrl: string }>)
    .find((p) => p.id === projectId)!;
  assert.ok(prjCard);

  // Thumbnail retrieves cleanly from MongoDB GridFS after API restart
  const prjBlob = await fetchUserBlob(resolveGridFsAssetUrl(apiOrigin, prjCard.thumbnailAssetId, 'thumbnail'));
  assert.ok(prjBlob.size > 0);
  assert.ok(prjBlob.type.startsWith('image/'));

  // Opening project returns exact updated revision 1 document
  const reopenedPrj = await restartedUserClient.get(`/projects/${projectId}`);
  assert.equal(reopenedPrj.data.data.revision, 1);
  assert.equal(reopenedPrj.data.data.document.pages[0].objects[0].text, 'Customer Updated Heading');

  // Missing thumbnail asset returns clean 404 error (allowing UI fallback instead of broken image icon)
  await assert.rejects(
    () => fetchUserBlob(resolveGridFsAssetUrl(apiOrigin, '6b14038185cc1ef229d6ffff', 'thumbnail')),
    (err: Error) => /not found/i.test(err.message),
  );
});
