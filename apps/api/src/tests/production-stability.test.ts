/**
 * FILE PURPOSE:
 * Automated production stability, request correlation, navigation guard, image LRU cache,
 * and controlled multi-user concurrency stress tests.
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
import { UserModel } from '../modules/users/user.model';
import { createAuthenticatedImageFetcher } from '../../../../packages/ui/src/lib/api';
import {
  auditedHardRedirect,
  getEditorLifecycleDiagnostics,
  getNavigationDiagnostics,
  recordEditorLifecycleEvent,
} from '../../../../packages/ui/src/lib/navigation-policy';
import type { DesignDocument } from '@roohae/shared';

const RUN_TAG = `stab_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
let server: http.Server;
let apiOrigin = '';
let adminId = '';
let categoryId = '';
let templateId = '';
const createdUserIds: string[] = [];
const createdProjectIds: string[] = [];
const createdAssetIds: string[] = [];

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
  adminId = String(admin._id);
  createdUserIds.push(adminId);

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

  const baseDoc: DesignDocument = {
    version: 1,
    width: 600,
    height: 400,
    pages: [
      {
        id: 'front',
        name: 'Front',
        background: '#ffffff',
        objects: [
          {
            id: 'editable-heading',
            type: 'textbox',
            name: 'Heading',
            left: 40,
            top: 40,
            width: 300,
            height: 60,
            text: 'Original',
            fontSize: 24,
            fill: '#111111',
            editable: true,
            locked: false,
            hidden: false,
            placeholderLabel: 'Heading',
          },
        ],
      },
    ],
  };

  const tpl = await TemplateModel.create({
    title: `Template ${RUN_TAG}`,
    slug: `tpl-${RUN_TAG}`,
    categoryId,
    width: 600,
    height: 400,
    unit: 'px',
    orientation: 'landscape',
    status: 'published',
    document: baseDoc,
    draftDocument: baseDoc,
    publishedVersionNumber: 1,
    createdBy: adminId,
  });
  templateId = String(tpl._id);
  const v1 = await TemplateVersionModel.create({
    templateId,
    versionNumber: 1,
    title: tpl.title,
    document: baseDoc,
    documentHash: crypto.createHash('sha256').update(JSON.stringify(baseDoc)).digest('hex'),
    publishedBy: adminId,
    publishedAt: new Date(),
  });
  tpl.set('publishedVersionId', v1._id);
  await tpl.save();
});

after(async () => {
  await Promise.all([
    ProjectModel.deleteMany({ _id: { $in: createdProjectIds } }),
    AssetModel.deleteMany({ _id: { $in: createdAssetIds } }),
    TemplateVersionModel.deleteMany({ templateId }),
    TemplateModel.deleteMany({ _id: templateId }),
    CategoryModel.deleteMany({ _id: categoryId }),
    UserModel.deleteMany({ _id: { $in: createdUserIds } }),
  ]).catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await disconnectDatabase();
});

test('1. API echoes/generates X-Request-Id correlation header on success and error responses', async () => {
  const customId = `corr_${RUN_TAG}`;
  const okRes = await fetch(`${apiOrigin}/health`, {
    headers: { 'X-Request-Id': customId },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('x-request-id'), customId);

  const errRes = await fetch(`${apiOrigin}/api/v1/projects/000000000000000000000000`, {
    headers: { 'X-Request-Id': customId },
  });
  assert.equal(errRes.status, 401);
  assert.equal(errRes.headers.get('x-request-id'), customId);
  const body = (await errRes.json()) as { error?: { requestId?: string } };
  assert.equal(body.error?.requestId, customId);
});

test('2. Navigation policy blocks hard redirects inside editor routes or with unsaved changes', () => {
  const g = globalThis as unknown as {
    window?: { location: { pathname: string; assign: (url: string) => void } };
  };
  const origWin = g.window;
  let assignedUrl: string | null = null;
  g.window = {
    location: {
      pathname: '/editor/proj_123',
      assign: (url: string) => {
        assignedUrl = url;
      },
    },
  };

  try {
    const blockedInEditor = auditedHardRedirect('/login', {
      trigger: 'auth_refresh_failed',
      source: 'test',
      reason: 'expired',
    });
    assert.equal(blockedInEditor, false);
    assert.equal(assignedUrl, null);

    g.window.location.pathname = '/dashboard';
    const blockedUnsaved = auditedHardRedirect('/login', {
      trigger: 'auth_refresh_failed',
      source: 'test',
      reason: 'expired',
      hasUnsavedChanges: true,
    });
    assert.equal(blockedUnsaved, false);
    assert.equal(assignedUrl, null);

    const allowedDashboard = auditedHardRedirect('/login', {
      trigger: 'auth_refresh_failed',
      source: 'test',
      reason: 'expired',
      hasUnsavedChanges: false,
    });
    assert.equal(allowedDashboard, true);
    assert.equal(assignedUrl, '/login');
    assert.ok(getNavigationDiagnostics().length >= 3);
  } finally {
    if (origWin === undefined) {
      delete g.window;
    } else {
      g.window = origWin;
    }
  }
});

test('3. Authenticated image fetcher deduplicates concurrent fetches and serves from LRU cache', async () => {
  let networkCalls = 0;
  const mockClient = {
    get: async () => {
      networkCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer,
        headers: { 'content-type': 'image/png' },
      };
    },
  } as unknown as Parameters<typeof createAuthenticatedImageFetcher>[0];

  const fetcher = createAuthenticatedImageFetcher(mockClient, 'https://api.roohae.test');
  const url = 'https://api.roohae.test/api/v1/assets/asset_cache_1/content?variant=thumbnail';

  const [b1, b2, b3] = await Promise.all([fetcher(url), fetcher(url), fetcher(url)]);
  assert.equal(b1.size, 8);
  assert.equal(b2.size, 8);
  assert.equal(b3.size, 8);
  assert.equal(networkCalls, 1);

  const b4 = await fetcher(url);
  assert.equal(b4.size, 8);
  assert.equal(networkCalls, 1);
});

test('4. Multi-user concurrent workflow stress test (6 concurrent users)', async () => {
  const hash = await bcrypt.hash('UserPass!2026', 10);
  const users = await Promise.all(
    Array.from({ length: 6 }, async (_, idx) => {
      const user = await UserModel.create({
        name: `StressUser ${idx} ${RUN_TAG}`,
        email: `stress-${idx}-${RUN_TAG}@roohae.test`,
        passwordHash: hash,
        role: 'user',
        isActive: true,
      });
      const uid = String(user._id);
      createdUserIds.push(uid);
      const token = signAccessToken(uid, user.email, 'user', []);
      return { uid, token, idx };
    }),
  );

  const startedAt = Date.now();
  const results = await Promise.all(
    users.map(async ({ token, idx }) => {
      const listRes = await fetch(`${apiOrigin}/api/v1/templates`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(listRes.status, 200);

      const createRes = await fetch(`${apiOrigin}/api/v1/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ templateId, title: `Stress Design ${idx}` }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { data: { id: string; revision: number; document: DesignDocument } };
      createdProjectIds.push(created.data.id);

      const png = await sharp({
        create: { width: 8, height: 8, channels: 3, background: { r: idx * 30, g: 120, b: 200 } },
      })
        .png()
        .toBuffer();
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), `u${idx}.png`);
      const upRes = await fetch(`${apiOrigin}/api/v1/assets/replacements`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Upload-Operation-Id': `stress_op_${idx}_${RUN_TAG}`,
        },
        body: form,
      });
      assert.equal(upRes.status, 201);
      const upJson = (await upRes.json()) as { data: Array<{ id: string }> };
      createdAssetIds.push(upJson.data[0]!.id);

      const nextDoc = structuredClone(created.data.document);
      nextDoc.pages[0]!.objects[0]!.text = `Updated by user ${idx}`;
      const patchRes = await fetch(`${apiOrigin}/api/v1/projects/${created.data.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          document: nextDoc,
          expectedRevision: created.data.revision,
        }),
      });
      assert.equal(patchRes.status, 200);
      const saved = (await patchRes.json()) as { data: { revision: number } };
      assert.equal(saved.data.revision, created.data.revision + 1);
      return true;
    }),
  );

  const elapsedMs = Date.now() - startedAt;
  assert.equal(results.length, 6);
  assert.ok(elapsedMs < 30_000, `Concurrent 6-user flow took ${elapsedMs}ms`);
});

test('5. Editor lifecycle diagnostics record mount and project_created without unexpected unmount', () => {
  const sid = `ed_test_${RUN_TAG}`;
  recordEditorLifecycleEvent({
    sessionId: sid,
    event: 'editor_mount',
    route: `/design/${templateId}`,
    documentId: templateId,
  });
  recordEditorLifecycleEvent({
    sessionId: sid,
    event: 'project_created',
    route: '/editor/proj_new_1',
    documentId: 'proj_new_1',
    serverRevision: 1,
  });
  const events = getEditorLifecycleDiagnostics().filter((e) => e.sessionId === sid);
  assert.equal(events.length, 2);
  assert.equal(events[0]!.event, 'editor_mount');
  assert.equal(events[1]!.event, 'project_created');
  assert.equal(events.some((e) => e.event === 'editor_unmount'), false);
});
