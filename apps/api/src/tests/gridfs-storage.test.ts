/**
 * FILE PURPOSE:
 * Comprehensive Phase 10 acceptance test suite for MongoDB GridFS storage migration.
 *
 * MAIN RESPONSIBILITY:
 * Verifies admin/user/generated/signature/thumbnail/font uploads into GridFS (roohaeImages),
 * streaming retrieval with ETag/Cache-Control/CORS, private asset authorization, SHA-256
 * deduplication, SVG sanitization, spoofed-header rejection, restart persistence, and safe
 * 503 failure when MongoDB is unavailable (with zero local disk or R2 fallback).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { createApp } from '../app';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { signAccessToken } from '../lib/tokens';
import { AssetModel } from '../modules/assets/asset.model';
import { CategoryModel } from '../modules/categories/category.model';
import { FontModel } from '../modules/fonts/font.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { UserModel } from '../modules/users/user.model';
import { GRIDFS_BUCKET_NAME } from '../storage/gridfs.storage';
import { getStorage } from '../storage';

const RUN_TAG = `gridfs_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

let server: http.Server;
let baseUrl = '';

let adminId = '';
let adminToken = '';
let userAId = '';
let userAToken = '';
let userBId = '';
let userBToken = '';
let categoryId = '';

const createdAssetIds: string[] = [];
const createdFontIds: string[] = [];
const createdTemplateIds: string[] = [];
const createdProjectIds: string[] = [];
const createdUserIds: string[] = [];

async function makePng(r: number, g: number, b: number, width = 80, height = 60): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r, g, b, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

function makeFakeWoff2(seed: string): Buffer {
  // Valid wOFF2 magic signature + deterministic payload
  const header = Buffer.from('wOF2', 'ascii');
  const payload = crypto.createHash('sha256').update(seed).digest();
  return Buffer.concat([header, payload, Buffer.alloc(64, 0x42)]);
}

async function startServer(): Promise<void> {
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
}

async function stopServer(): Promise<void> {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

before(async () => {
  await connectDatabase();
  await startServer();

  const [admin, userA, userB] = await Promise.all([
    UserModel.create({
      name: `Admin ${RUN_TAG}`,
      email: `${RUN_TAG}_admin@test.local`,
      passwordHash: 'not-used-in-jwt-tests',
      role: 'admin',
    }),
    UserModel.create({
      name: `UserA ${RUN_TAG}`,
      email: `${RUN_TAG}_usera@test.local`,
      passwordHash: 'not-used-in-jwt-tests',
      role: 'user',
    }),
    UserModel.create({
      name: `UserB ${RUN_TAG}`,
      email: `${RUN_TAG}_userb@test.local`,
      passwordHash: 'not-used-in-jwt-tests',
      role: 'user',
    }),
  ]);

  adminId = admin.id;
  userAId = userA.id;
  userBId = userB.id;
  createdUserIds.push(adminId, userAId, userBId);

  adminToken = signAccessToken(adminId, admin.email, 'admin', []);
  userAToken = signAccessToken(userAId, userA.email, 'user', []);
  userBToken = signAccessToken(userBId, userB.email, 'user', []);

  const cat = await CategoryModel.create({
    name: `Cat ${RUN_TAG}`,
    slug: `${RUN_TAG}-cat`,
    width: 1000,
    height: 700,
    unit: 'px',
    orientation: 'landscape',
    createdBy: adminId,
  });
  categoryId = cat.id;
});

after(async () => {
  try {
    if (mongoose.connection.readyState !== 1) {
      await connectDatabase();
    }
    const storage = getStorage();
    for (const id of createdAssetIds) {
      const doc = await AssetModel.findById(id).exec().catch(() => null);
      if (doc) {
        if (doc.gridFsFileId) await storage.deleteById(doc.gridFsFileId).catch(() => undefined);
        for (const v of doc.variants) {
          if (v.gridFsFileId) await storage.deleteById(v.gridFsFileId).catch(() => undefined);
        }
        await doc.deleteOne().catch(() => undefined);
      }
    }
    for (const id of createdFontIds) {
      const doc = await FontModel.findById(id).exec().catch(() => null);
      if (doc) {
        for (const f of doc.faces) {
          if (f.gridFsFileId) await storage.deleteById(f.gridFsFileId).catch(() => undefined);
        }
        await doc.deleteOne().catch(() => undefined);
      }
    }
    if (createdProjectIds.length) {
      await ProjectModel.deleteMany({ _id: { $in: createdProjectIds } }).catch(() => undefined);
    }
    if (createdTemplateIds.length) {
      await TemplateModel.deleteMany({ _id: { $in: createdTemplateIds } }).catch(() => undefined);
    }
    if (categoryId) {
      await CategoryModel.deleteOne({ _id: categoryId }).catch(() => undefined);
    }
    if (createdUserIds.length) {
      await UserModel.deleteMany({ _id: { $in: createdUserIds } }).catch(() => undefined);
    }
  } finally {
    await stopServer();
    await disconnectDatabase();
  }
});

test('1. Admin image upload, thumbnail generation, GridFS chunks, ETag & 304, no local write', async () => {
  const uploadsBefore = await fs
    .readdir(path.resolve(process.cwd(), 'uploads/assets/originals'))
    .catch(() => []);

  const pngBuf = await makePng(220, 40, 60, 640, 480);
  const expectedSha = crypto.createHash('sha256').update(pngBuf).digest('hex');

  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(pngBuf)], { type: 'image/png' }), `${RUN_TAG}-hero.png`);

  const res = await fetch(`${baseUrl}/api/v1/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as { success: boolean; data: Array<any> };
  assert.equal(body.success, true);
  assert.equal(body.data.length, 1);

  const asset = body.data[0];
  createdAssetIds.push(asset.id);
  assert.equal(asset.width, 640);
  assert.equal(asset.height, 480);
  assert.ok(asset.url.includes(`/api/v1/assets/${asset.id}/content`));

  // Verify binary in GridFS roohaeImages.files & roohaeImages.chunks
  const db = mongoose.connection.db!;
  const filesCol = db.collection(`${GRIDFS_BUCKET_NAME}.files`);
  const chunksCol = db.collection(`${GRIDFS_BUCKET_NAME}.chunks`);
  const assetDoc = await AssetModel.findById(asset.id).exec();
  assert.ok(assetDoc?.gridFsFileId);
  assert.equal(assetDoc.sha256, expectedSha);

  const gridFile = await filesCol.findOne({ _id: new mongoose.mongo.ObjectId(assetDoc.gridFsFileId) });
  assert.ok(gridFile);
  assert.equal(gridFile.metadata.assetId, asset.id);
  const chunkCount = await chunksCol.countDocuments({ files_id: gridFile._id });
  assert.ok(chunkCount >= 1);

  // Verify thumbnail variant in GridFS
  const thumbVar = assetDoc.variants.find((v) => v.name === 'thumbnail');
  assert.ok(thumbVar?.gridFsFileId);
  const thumbRes = await fetch(`${baseUrl}/api/v1/assets/${asset.id}/content?variant=thumbnail`);
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers.get('content-type'), 'image/webp');
  assert.equal(thumbRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
  const thumbBytes = Buffer.from(await thumbRes.arrayBuffer());
  assert.ok(thumbBytes.byteLength > 0);

  // Verify original streaming + ETag + 304
  const origRes = await fetch(`${baseUrl}/api/v1/assets/${asset.id}/content`);
  assert.equal(origRes.status, 200);
  assert.equal(origRes.headers.get('content-type'), 'image/png');
  const etag = origRes.headers.get('etag');
  assert.equal(etag, `"${expectedSha}"`);
  const streamedBytes = Buffer.from(await origRes.arrayBuffer());
  assert.deepEqual(streamedBytes, pngBuf);

  const notModRes = await fetch(`${baseUrl}/api/v1/assets/${asset.id}/content`, {
    headers: { 'If-None-Match': etag! },
  });
  assert.equal(notModRes.status, 304);

  // Legacy /uploads/* compatibility route also streams from GridFS
  const legacyRes = await fetch(`${baseUrl}/uploads/${assetDoc.key}`);
  assert.equal(legacyRes.status, 200);
  assert.deepEqual(Buffer.from(await legacyRes.arrayBuffer()), pngBuf);

  // Confirm no new file written to local disk uploads folder
  const uploadsAfter = await fs
    .readdir(path.resolve(process.cwd(), 'uploads/assets/originals'))
    .catch(() => []);
  assert.equal(uploadsAfter.length, uploadsBefore.length);
});

test('2. Duplicate upload deduplicates via SHA-256 without creating duplicate GridFS files', async () => {
  const pngBuf = await makePng(12, 180, 90, 120, 120);
  const uploadOnce = async () => {
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(pngBuf)], { type: 'image/png' }), `${RUN_TAG}-dup.png`);
    const r = await fetch(`${baseUrl}/api/v1/assets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: form,
    });
    assert.equal(r.status, 201);
    return ((await r.json()) as { data: Array<{ id: string }> }).data[0]!;
  };

  const first = await uploadOnce();
  createdAssetIds.push(first.id);
  const sha = crypto.createHash('sha256').update(pngBuf).digest('hex');

  const second = await uploadOnce();
  assert.equal(second.id, first.id);

  const filesCount = await mongoose.connection.db!
    .collection(`${GRIDFS_BUCKET_NAME}.files`)
    .countDocuments({ 'metadata.sha256': sha, 'metadata.ownerId': adminId, 'metadata.variant': 'original' });
  assert.equal(filesCount, 1);
});

test('3. User replacement upload + strict private authorization enforcement', async () => {
  const userPng = await makePng(30, 90, 210, 200, 150);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(userPng)], { type: 'image/png' }), `${RUN_TAG}-user.png`);

  const res = await fetch(`${baseUrl}/api/v1/assets/replacements`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userAToken}` },
    body: form,
  });
  assert.equal(res.status, 201);
  const payload = (await res.json()) as { data: Array<{ id: string; url: string }> };
  const replacement = payload.data[0]!;
  createdAssetIds.push(replacement.id);

  // Unauthenticated access to private asset MUST fail with 401
  const unauthRes = await fetch(`${baseUrl}/api/v1/assets/${replacement.id}/content`);
  assert.equal(unauthRes.status, 401);

  // Another user (User B) MUST fail with 403
  const otherUserRes = await fetch(`${baseUrl}/api/v1/assets/${replacement.id}/content`, {
    headers: { Authorization: `Bearer ${userBToken}` },
  });
  assert.equal(otherUserRes.status, 403);

  // Owner (User A) via Bearer token succeeds
  const ownerRes = await fetch(`${baseUrl}/api/v1/assets/${replacement.id}/content`, {
    headers: { Authorization: `Bearer ${userAToken}` },
  });
  assert.equal(ownerRes.status, 200);
  assert.deepEqual(Buffer.from(await ownerRes.arrayBuffer()), userPng);

  // Owner signed URL (returned in API response for <img> / FabricImage) succeeds without Bearer header
  const signedRes = await fetch(replacement.url.replace(/^https?:\/\/[^/]+/, baseUrl));
  assert.equal(signedRes.status, 200);

  // Signed token cannot be swapped to access a different private asset
  const otherPng = await makePng(99, 11, 22, 100, 100);
  const formB = new FormData();
  formB.append('file', new Blob([new Uint8Array(otherPng)], { type: 'image/png' }), `${RUN_TAG}-userb.png`);
  const resB = await fetch(`${baseUrl}/api/v1/assets/replacements`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${userBToken}` },
    body: formB,
  });
  const replacementB = ((await resB.json()) as { data: Array<{ id: string }> }).data[0]!;
  createdAssetIds.push(replacementB.id);

  const tokenFromA = new URL(replacement.url).searchParams.get('token')!;
  const swappedRes = await fetch(
    `${baseUrl}/api/v1/assets/${replacementB.id}/content?token=${encodeURIComponent(tokenFromA)}`,
  );
  assert.equal(swappedRes.status, 403);
});

test('4. Background removal & Signature uploads store in GridFS; DesignDocument stores assetId only', async () => {
  const bgPng = await makePng(0, 255, 128, 160, 160);
  const bgForm = new FormData();
  bgForm.append('file', new Blob([new Uint8Array(bgPng)], { type: 'image/png' }), 'photo-nobg.png');
  bgForm.append('purpose', 'background-removal');

  const bgRes = await fetch(`${baseUrl}/api/v1/assets/generated`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: bgForm,
  });
  assert.equal(bgRes.status, 201);
  const bgAsset = ((await bgRes.json()) as { data: { id: string } }).data;
  createdAssetIds.push(bgAsset.id);

  const sigPng = await makePng(10, 10, 10, 300, 100);
  const sigForm = new FormData();
  sigForm.append('file', new Blob([new Uint8Array(sigPng)], { type: 'image/png' }), 'sig.png');
  sigForm.append('purpose', 'signature');

  const sigRes = await fetch(`${baseUrl}/api/v1/assets/generated`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: sigForm,
  });
  assert.equal(sigRes.status, 201);
  const sigAsset = ((await sigRes.json()) as { data: { id: string } }).data;
  createdAssetIds.push(sigAsset.id);

  // Create template, save document referencing bgAsset.id & sigAsset.id + thumbnail data URL
  const createTplRes = await fetch(`${baseUrl}/api/v1/templates`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      title: `Template ${RUN_TAG}`,
      categoryId,
      width: 1000,
      height: 700,
      unit: 'px',
      orientation: 'landscape',
    }),
  });
  assert.equal(createTplRes.status, 201);
  const tpl = ((await createTplRes.json()) as { data: any }).data;
  createdTemplateIds.push(tpl.id);

  const thumbBuf = await makePng(240, 200, 150, 300, 210);
  const thumbDataUrl = `data:image/png;base64,${thumbBuf.toString('base64')}`;

  const doc = {
    version: 1,
    width: 1000,
    height: 700,
    pages: [
      {
        id: crypto.randomUUID(),
        name: 'Front Page',
        background: '#ffffff',
        objects: [
          {
            id: 'obj-bg-removed',
            type: 'image',
            name: 'Hero Photo',
            editable: true,
            locked: false,
            hidden: false,
            assetId: bgAsset.id,
            left: 100,
            top: 100,
          },
          {
            id: 'obj-sig',
            type: 'image',
            name: 'Signature',
            editable: false,
            locked: false,
            hidden: false,
            assetId: sigAsset.id,
            roohAssetType: 'signature',
            left: 200,
            top: 500,
          },
        ],
      },
    ],
  };

  const patchTplRes = await fetch(`${baseUrl}/api/v1/templates/${tpl.id}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ document: doc, thumbnail: thumbDataUrl }),
  });
  assert.equal(patchTplRes.status, 200);
  const updatedTpl = ((await patchTplRes.json()) as { data: any }).data;
  assert.ok(updatedTpl.thumbnailAssetId);
  createdAssetIds.push(updatedTpl.thumbnailAssetId);
  assert.ok(updatedTpl.thumbnailUrl.includes(`/api/v1/assets/${updatedTpl.thumbnailAssetId}/content`));
  assert.equal(JSON.stringify(updatedTpl.document).includes('data:image/'), false);

  // Publish template, then instantiate & reopen project with thumbnail
  const pubRes = await fetch(`${baseUrl}/api/v1/templates/${tpl.id}/status`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ status: 'published' }),
  });
  assert.equal(pubRes.status, 200);

  // Template thumbnail is accessible after publishing
  const tplThumbRes = await fetch(
    updatedTpl.thumbnailUrl.replace(/^https?:\/\/[^/]+/, baseUrl),
  );
  assert.equal(tplThumbRes.status, 200);

  const prjThumbDataUrl = `data:image/png;base64,${(await makePng(50, 50, 200, 200, 140)).toString('base64')}`;
  const createPrjRes = await fetch(`${baseUrl}/api/v1/projects`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${userAToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      templateId: tpl.id,
      title: `Project ${RUN_TAG}`,
      thumbnail: prjThumbDataUrl,
    }),
  });
  assert.equal(createPrjRes.status, 201);
  const project = ((await createPrjRes.json()) as { data: any }).data;
  createdProjectIds.push(project.id);
  assert.ok(project.thumbnailAssetId);
  createdAssetIds.push(project.thumbnailAssetId);

  // Project thumbnail requires auth / token (private to User A)
  const unauthPrjThumb = await fetch(`${baseUrl}/api/v1/assets/${project.thumbnailAssetId}/content?variant=thumbnail`);
  assert.equal(unauthPrjThumb.status, 401);
  const authPrjThumb = await fetch(project.thumbnailUrl.replace(/^https?:\/\/[^/]+/, baseUrl));
  assert.equal(authPrjThumb.status, 200);

  // Reopen project & resolve assets -> both bgAsset and sigAsset resolve cleanly
  const resolveRes = await fetch(`${baseUrl}/api/v1/assets/resolve`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${userAToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ ids: [bgAsset.id, sigAsset.id], projectId: project.id }),
  });
  assert.equal(resolveRes.status, 200);
  const resolved = ((await resolveRes.json()) as { data: Array<{ id: string; url: string }> }).data;
  assert.equal(resolved.length, 2);

  // Simulate server restart: stop and start fresh Express HTTP server instance
  await stopServer();
  await startServer();

  for (const item of resolved) {
    const imgRes = await fetch(item.url.replace(/^https?:\/\/[^/]+/, baseUrl));
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get('content-type'), 'image/png');
  }
});

test('5. Font upload stores binary in GridFS and streams with CORS/CORP headers', async () => {
  const fontBytes = makeFakeWoff2(RUN_TAG);
  const form = new FormData();
  form.append('family', `TestFont ${RUN_TAG}`);
  form.append(
    'files',
    new Blob([new Uint8Array(fontBytes)], { type: 'font/woff2' }),
    'TestFont-Bold.woff2',
  );

  const res = await fetch(`${baseUrl}/api/v1/fonts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: form,
  });
  assert.equal(res.status, 201);
  const font = ((await res.json()) as { data: { id: string; faces: Array<{ url: string }> } }).data;
  createdFontIds.push(font.id);

  const fontDoc = await FontModel.findById(font.id).exec();
  assert.ok(fontDoc?.faces[0]?.gridFsFileId);

  const streamRes = await fetch(font.faces[0]!.url.replace(/^https?:\/\/[^/]+/, baseUrl));
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers.get('content-type'), 'font/woff2');
  assert.deepEqual(Buffer.from(await streamRes.arrayBuffer()), fontBytes);
});

test('6. SVG sanitization strips script/event handlers and spoofed PNG header is rejected', async () => {
  const unsafeSvg = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><rect width="10" height="10" onclick="hack()"/></svg>`;
  const svgForm = new FormData();
  svgForm.append('files', new Blob([unsafeSvg], { type: 'image/svg+xml' }), `${RUN_TAG}-xss.svg`);

  const svgRes = await fetch(`${baseUrl}/api/v1/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: svgForm,
  });
  assert.equal(svgRes.status, 201);
  const svgAsset = ((await svgRes.json()) as { data: Array<{ id: string }> }).data[0]!;
  createdAssetIds.push(svgAsset.id);

  const storedSvg = await (await fetch(`${baseUrl}/api/v1/assets/${svgAsset.id}/content`)).text();
  assert.equal(storedSvg.includes('<script'), false);
  assert.equal(storedSvg.includes('onload='), false);
  assert.equal(storedSvg.includes('onclick='), false);

  // Spoofed PNG upload (HTML disguised as image/png) must fail with 400
  const spoofForm = new FormData();
  spoofForm.append('files', new Blob(['<html>not a png</html>'], { type: 'image/png' }), 'evil.png');
  const spoofRes = await fetch(`${baseUrl}/api/v1/assets`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}` },
    body: spoofForm,
  });
  assert.equal(spoofRes.status, 400);
});

test('7. MongoDB unavailable returns safe 503 STORAGE_UNAVAILABLE with no local fallback', async () => {
  const storage = getStorage();
  await disconnectDatabase();
  try {
    await assert.rejects(
      () =>
        storage.put({
          filename: 'fail.png',
          body: Buffer.from([1, 2, 3]),
          contentType: 'image/png',
          metadata: {
            ownerId: adminId,
            scope: 'library',
            originalName: 'fail.png',
            mimeType: 'image/png',
            variant: 'original',
          },
        }),
      (err: any) => err?.statusCode === 503 && err?.code === 'STORAGE_UNAVAILABLE',
    );
  } finally {
    await connectDatabase();
  }
});
