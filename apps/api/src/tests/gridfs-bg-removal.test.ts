/**
 * FILE PURPOSE:
 * Automated unit and integration tests for GridFS URL resolution, authenticated
 * binary image loading (with automatic token refresh), CORS/CORP canvas compatibility,
 * and end-to-end background-removed PNG persistence in MongoDB GridFS.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import bcrypt from 'bcryptjs';
import { createApp } from '../app';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { env } from '../config/env';
import { signAccessToken, signRefreshToken } from '../lib/tokens';
import { AssetModel } from '../modules/assets/asset.model';
import { RefreshSessionModel } from '../modules/auth/session.model';
import { CategoryModel } from '../modules/categories/category.model';
import { TemplateModel } from '../modules/templates/template.model';
import { UserModel } from '../modules/users/user.model';
import { getStorage } from '../storage';
import type { AuthTokens } from '@roohae/shared';
import {
  createApiClient,
  createAuthenticatedImageFetcher,
  resolveGridFsAssetUrl,
} from '../../../../packages/ui/src/lib/api';

const RUN_TAG = `bg_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

let server: http.Server;
let baseUrl = '';
let apiOrigin = '';
let adminId = '';
let adminEmail = '';
let userId = '';
let otherUserId = '';
let categoryId = '';
let templateId = '';
const createdAssetIds: string[] = [];

async function makePngWithWhiteBorder(): Promise<Buffer> {
  // 40x40 RGBA image: white border around a solid indigo square
  const w = 40;
  const h = 40;
  const raw = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const isCenter = x >= 10 && x < 30 && y >= 10 && y < 30;
      raw[idx] = isCenter ? 99 : 255;
      raw[idx + 1] = isCenter ? 102 : 255;
      raw[idx + 2] = isCenter ? 241 : 255;
      raw[idx + 3] = 255;
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

function applyBorderBackgroundRemoval(rgba: Buffer, w: number, h: number, tol = 30): Buffer {
  const out = Buffer.from(rgba);
  const border: Array<[number, number, number]> = [];
  for (let x = 0; x < w; x++) {
    const t = x * 4;
    const b = ((h - 1) * w + x) * 4;
    border.push([out[t]!, out[t + 1]!, out[t + 2]!], [out[b]!, out[b + 1]!, out[b + 2]!]);
  }
  let rSum = 0, gSum = 0, bSum = 0;
  for (const [r, g, b] of border) {
    rSum += r;
    gSum += g;
    bSum += b;
  }
  const bgR = Math.round(rSum / border.length);
  const bgG = Math.round(gSum / border.length);
  const bgB = Math.round(bSum / border.length);
  const softEdge = tol * 0.6;

  for (let i = 0; i < out.length; i += 4) {
    const dist = Math.hypot(out[i]! - bgR, out[i + 1]! - bgG, out[i + 2]! - bgB);
    if (dist < tol - softEdge) {
      out[i + 3] = 0;
    } else if (dist < tol + softEdge) {
      const alpha = Math.round(((dist - (tol - softEdge)) / (2 * softEdge)) * 255);
      out[i + 3] = Math.min(out[i + 3]!, alpha);
    }
  }
  return out;
}

before(async () => {
  await connectDatabase();

  // Ensure production origins are recognized by test app CORS config
  for (const prodOrigin of ['https://roohae.com', 'https://www.roohae.com']) {
    if (!env.CORS_ORIGINS.includes(prodOrigin)) {
      env.CORS_ORIGINS.push(prodOrigin);
    }
  }

  const expressApp = createApp();
  server = http.createServer(expressApp);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address() as AddressInfo;
  apiOrigin = `http://127.0.0.1:${addr.port}`;
  baseUrl = `${apiOrigin}/api/v1`;

  adminEmail = `${RUN_TAG}_admin@test.local`;
  const adminPasswordHash = await bcrypt.hash('Password123!', 10);
  const admin = await UserModel.create({
    name: 'BG Test Admin',
    email: adminEmail,
    passwordHash: adminPasswordHash,
    role: 'admin',
    permissions: ['*'],
    isActive: true,
  });
  adminId = admin.id;

  const user = await UserModel.create({
    name: 'BG Test User',
    email: `${RUN_TAG}_user@test.local`,
    passwordHash: 'Password123!',
    role: 'user',
    permissions: [],
    isActive: true,
  });
  userId = user.id;

  const otherUser = await UserModel.create({
    name: 'BG Other User',
    email: `${RUN_TAG}_other@test.local`,
    passwordHash: 'Password123!',
    role: 'user',
    permissions: [],
    isActive: true,
  });
  otherUserId = otherUser.id;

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

  const storage = getStorage();
  for (const assetId of createdAssetIds) {
    const asset = await AssetModel.findById(assetId).lean();
    if (asset?.gridFsFileId) await storage.deleteById(asset.gridFsFileId).catch(() => {});
    for (const v of asset?.variants ?? []) {
      if (v.gridFsFileId) await storage.deleteById(v.gridFsFileId).catch(() => {});
    }
    await AssetModel.deleteOne({ _id: assetId }).catch(() => {});
  }

  if (templateId) await TemplateModel.deleteOne({ _id: templateId }).catch(() => {});
  if (categoryId) await CategoryModel.deleteOne({ _id: categoryId }).catch(() => {});
  await RefreshSessionModel.deleteMany({ userId: { $in: [adminId, userId, otherUserId] } }).catch(() => {});
  await UserModel.deleteMany({ _id: { $in: [adminId, userId, otherUserId] } }).catch(() => {});
  await disconnectDatabase();
});

test('1. resolveGridFsAssetUrl builds production URLs without localhost and strips query tokens', () => {
  const sampleId = '6b14038185cc1ef229d6f0fc';

  // Raw ObjectId -> production GridFS content URL
  assert.equal(
    resolveGridFsAssetUrl('https://api.roohae.com', sampleId),
    `https://api.roohae.com/api/v1/assets/${sampleId}/content`,
  );

  // Stale localhost URL (missing /content + trailing token) -> rewritten cleanly to production origin
  const rewritten = resolveGridFsAssetUrl(
    'https://api.roohae.com/',
    `http://localhost:4005/api/v1/assets/${sampleId}?token=stale.jwt.token`,
  );
  assert.equal(rewritten, `https://api.roohae.com/api/v1/assets/${sampleId}/content`);
  assert.ok(!rewritten.includes('localhost'));
  assert.ok(!rewritten.includes('token='));

  // Variant preserved while stripping token
  assert.equal(
    resolveGridFsAssetUrl(
      'https://api.roohae.com',
      `http://localhost:4005/api/v1/assets/${sampleId}/content?variant=thumbnail&token=secret`,
    ),
    `https://api.roohae.com/api/v1/assets/${sampleId}/content?variant=thumbnail`,
  );

  // Local dev URL resolution
  assert.equal(
    resolveGridFsAssetUrl('http://localhost:4005', sampleId),
    `http://localhost:4005/api/v1/assets/${sampleId}/content`,
  );
});

test('2. Authenticated image loader fetches public & private GridFS images and auto-refreshes expired tokens', async () => {
  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: adminEmail, password: 'Password123!' }),
  });
  assert.equal(loginRes.status, 200);
  const loginJson = (await loginRes.json()) as { data: { refreshToken: string } };

  // Start with a revoked/invalid accessToken so first fetch hits 401 and must single-flight refresh
  let storedTokens: AuthTokens | null = {
    accessToken: 'expired.invalid.jwt',
    refreshToken: loginJson.data.refreshToken,
  };
  let refreshCount = 0;

  const adminClient = createApiClient(apiOrigin, {
    scope: 'admin',
    getTokens: () => storedTokens,
    setTokens: (next) => {
      storedTokens = next;
    },
    onTokensRefreshed: () => {
      refreshCount++;
    },
    onSessionExpired: () => {
      assert.fail('Session should refresh cleanly instead of expiring');
    },
  });

  const pngBuf = await makePngWithWhiteBorder();

  // Upload public library asset as admin
  const libForm = new FormData();
  libForm.append('files', new Blob([new Uint8Array(pngBuf)], { type: 'image/png' }), 'library-card.png');
  const validAdminToken = signAccessToken(adminId, adminEmail, 'admin', ['*']);
  const libUpload = await fetch(`${baseUrl}/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${validAdminToken}` },
    body: libForm,
  });
  assert.equal(libUpload.status, 201);
  const libAsset = ((await libUpload.json()) as { data: Array<{ id: string }> }).data[0]!;
  createdAssetIds.push(libAsset.id);

  // Upload private replacement asset as user
  const userToken = signAccessToken(userId, `${RUN_TAG}_user@test.local`, 'user', []);
  const userForm = new FormData();
  userForm.append('file', new Blob([new Uint8Array(pngBuf)], { type: 'image/png' }), 'private-photo.png');
  const privUpload = await fetch(`${baseUrl}/assets/replacements`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userToken}` },
    body: userForm,
  });
  assert.equal(privUpload.status, 201);
  const privAsset = ((await privUpload.json()) as { data: Array<{ id: string }> }).data[0]!;
  createdAssetIds.push(privAsset.id);

  const fetchImageBlob = createAuthenticatedImageFetcher(adminClient, apiOrigin);

  // Fetching private asset with expired token triggers automatic refresh and returns image Blob
  const privBlob = await fetchImageBlob(resolveGridFsAssetUrl(apiOrigin, privAsset.id));
  assert.ok(privBlob.size > 0);
  assert.equal(privBlob.type, 'image/png');
  assert.ok(refreshCount >= 1, 'Expired token must trigger automatic token refresh');

  // Public library asset loads cleanly without query tokens
  const libBlob = await fetchImageBlob(libAsset.id);
  assert.ok(libBlob.size > 0);
  assert.equal(libBlob.type, 'image/png');
});

test('3. End-to-end Background Remover: draft template GridFS load, PNG upload, document save & reopen', async () => {
  const adminToken = signAccessToken(adminId, adminEmail, 'admin', ['*']);
  let tokens: AuthTokens | null = { accessToken: adminToken, refreshToken: '' };

  const adminClient = createApiClient(apiOrigin, {
    scope: 'admin',
    getTokens: () => tokens,
    setTokens: (t) => {
      tokens = t;
    },
    onSessionExpired: () => {},
  });
  const fetchImageBlob = createAuthenticatedImageFetcher(adminClient, apiOrigin);

  const sourcePng = await makePngWithWhiteBorder();
  const libForm = new FormData();
  libForm.append('files', new Blob([new Uint8Array(sourcePng)], { type: 'image/png' }), 'logo-bg.png');
  const uploadRes = await fetch(`${baseUrl}/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: libForm,
  });
  assert.equal(uploadRes.status, 201);
  const origAsset = ((await uploadRes.json()) as { data: Array<{ id: string }> }).data[0]!;
  createdAssetIds.push(origAsset.id);

  const initialDoc = {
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
            id: 'img-1',
            type: 'image',
            name: 'Logo',
            editable: true,
            locked: false,
            hidden: false,
            left: 200,
            top: 150,
            width: 40,
            height: 40,
            scaleX: 1,
            scaleY: 1,
            angle: 0,
            opacity: 1,
            assetId: origAsset.id,
          },
        ],
      },
    ],
  };

  // Create a DRAFT template and save the source image assetId into its document
  const createTplRes = await adminClient.post('/templates', {
    title: `${RUN_TAG} Draft BG Template`,
    categoryId,
    width: 1050,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
  });
  assert.equal(createTplRes.status, 201);
  templateId = createTplRes.data.data.id;
  await adminClient.patch(`/templates/${templateId}`, {
    document: initialDoc,
    expectedRevision: 0,
  });

  // 1. Load source image from GridFS via authenticated Blob fetcher
  const fetchedOrigBlob = await fetchImageBlob(resolveGridFsAssetUrl(apiOrigin, origAsset.id));
  const fetchedOrigBuf = Buffer.from(await fetchedOrigBlob.arrayBuffer());

  // 2. Decode & run border-color threshold background removal
  const { data: rawRgba, info } = await sharp(fetchedOrigBuf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const processedRgba = applyBorderBackgroundRemoval(rawRgba, info.width, info.height, 30);

  // Verify corner border pixel became transparent while center indigo pixel stayed opaque
  assert.equal(processedRgba[3], 0, 'Border pixel alpha must be 0');
  const centerIdx = (20 * info.width + 20) * 4;
  assert.equal(processedRgba[centerIdx + 3], 255, 'Center foreground pixel must remain opaque');

  const processedPng = await sharp(processedRgba, {
    raw: { width: info.width, height: info.height, channels: 4 },
  })
    .png()
    .toBuffer();

  // 3. Upload processed PNG to GridFS via /assets/generated linked to DRAFT templateId
  const genForm = new FormData();
  genForm.append('file', new Blob([new Uint8Array(processedPng)], { type: 'image/png' }), 'logo-nobg.png');
  genForm.append('purpose', 'background-removal');
  genForm.append('templateId', templateId);
  const genRes = await adminClient.post('/assets/generated', genForm);
  assert.equal(genRes.status, 201);
  const nobgAsset = genRes.data.data as { id: string; url: string };
  createdAssetIds.push(nobgAsset.id);

  // 4. Verify the generated asset on a DRAFT template loads cleanly via authenticated Blob fetcher
  //    (even though URL has no ?token= and template is draft!)
  const cleanUrl = resolveGridFsAssetUrl(apiOrigin, nobgAsset.url);
  assert.ok(!cleanUrl.includes('token='));
  const verifiedBlob = await fetchImageBlob(cleanUrl);
  assert.equal(verifiedBlob.type, 'image/png');
  assert.ok(verifiedBlob.size > 0);

  // 5. Save updated DesignDocument with new GridFS assetId (no Base64 in JSON!)
  const fetchedTpl = await adminClient.get(`/templates/${templateId}`);
  const updatedDoc = structuredClone(fetchedTpl.data.data.document);
  updatedDoc.pages[0].objects[0].assetId = nobgAsset.id;
  const saveRes = await adminClient.patch(`/templates/${templateId}`, {
    document: updatedDoc,
    expectedRevision: 1,
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.data.data.revision, 2);

  // 6. Reopen template and confirm resulting image is still retrievable from GridFS
  const reopened = await adminClient.get(`/templates/${templateId}`);
  const reopenedAssetId = reopened.data.data.document.pages[0].objects[0].assetId as string;
  assert.equal(reopenedAssetId, nobgAsset.id);
  const reopenedBlob = await fetchImageBlob(reopenedAssetId);
  const meta = await sharp(Buffer.from(await reopenedBlob.arrayBuffer())).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.hasAlpha, true);
});

test('4. CORS, CORP headers, missing GridFS assets, unauthorized access, and network failures', async () => {
  const otherUserToken = signAccessToken(otherUserId, `${RUN_TAG}_other@test.local`, 'user', []);
  let tokens: AuthTokens | null = { accessToken: otherUserToken, refreshToken: '' };
  const otherClient = createApiClient(apiOrigin, {
    scope: 'user',
    getTokens: () => tokens,
    setTokens: (t) => {
      tokens = t;
    },
    onSessionExpired: () => {},
  });
  const fetchImageBlob = createAuthenticatedImageFetcher(otherClient, apiOrigin);

  // CORS check for production origins https://roohae.com and https://www.roohae.com
  const targetAssetId = createdAssetIds[0]!;
  for (const origin of ['https://roohae.com', 'https://www.roohae.com']) {
    const res = await fetch(`${baseUrl}/assets/${targetAssetId}/content`, {
      headers: { Origin: origin },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), origin);
    assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  }

  // Missing GridFS asset -> friendly 404 message
  await assert.rejects(
    () => fetchImageBlob('6b14038185cc1ef229d6ffff'),
    (err: Error) => /not found/i.test(err.message),
  );

  // Unauthorized access to another user's private asset -> friendly 403 message
  const privateUserAssetId = createdAssetIds[1]!;
  await assert.rejects(
    () => fetchImageBlob(privateUserAssetId),
    (err: Error) => /permission/i.test(err.message),
  );

  // Network failure against unreachable port -> friendly network/CORS message
  const offlineClient = createApiClient('http://127.0.0.1:1', {
    scope: 'user',
    getTokens: () => tokens,
    setTokens: () => {},
    onSessionExpired: () => {},
  });
  const offlineFetcher = createAuthenticatedImageFetcher(offlineClient, 'http://127.0.0.1:1');
  await assert.rejects(
    () => offlineFetcher(targetAssetId),
    (err: Error) => /network or cors/i.test(err.message),
  );
});
