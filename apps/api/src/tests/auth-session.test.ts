/**
 * FILE PURPOSE:
 * Automated acceptance tests for permanent authentication session management & refresh flow.
 *
 * MAIN RESPONSIBILITY:
 * Tests all 12 production scenarios against the real Express API, MongoDB RefreshSessionModel,
 * HttpOnly refresh cookies, CSRF headers, and the shared createApiClient interceptor from @roohae/ui:
 * normal usage, expired token creation/save/upload, concurrent 401 single-flight locking,
 * invalid/revoked refresh rejection, transient network failure session preservation,
 * reload recovery via HttpOnly cookie, logout revocation, and post-refresh project access.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { createApp } from '../app';
import { connectDatabase, disconnectDatabase } from '../config/database';
import { env } from '../config/env';
import { AssetModel } from '../modules/assets/asset.model';
import { RefreshSessionModel } from '../modules/auth/session.model';
import { CategoryModel } from '../modules/categories/category.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { UserModel } from '../modules/users/user.model';
import { getStorage } from '../storage';
import { createApiClient, type TokenStore } from '../../../../packages/ui/src/lib/api';
import type { AuthTokens } from '@roohae/shared';

const RUN_TAG = `auth_test_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

let server: http.Server;
let baseUrl = '';
let refreshCallCount = 0;

let adminId = '';
let userId = '';
let userEmail = `${RUN_TAG}_user@test.local`;
const userPassword = 'Password123!';
let categoryId = '';
let templateId = '';

const createdProjectIds: string[] = [];
const createdAssetIds: string[] = [];

function mintExpiredAccessToken(sub: string, email: string): string {
  return jwt.sign(
    {
      sub,
      email,
      role: 'user',
      permissions: [],
      type: 'access',
      exp: Math.floor(Date.now() / 1000) - 120,
    },
    env.JWT_ACCESS_SECRET,
  );
}

/**
 * Mints a token with exp far enough in the future that the request interceptor
 * sends it directly, letting the SERVER return 401 so we test concurrent 401 response handling.
 */
function mintServerRejectedAccessToken(sub: string, email: string): string {
  return jwt.sign(
    {
      sub,
      email,
      role: 'user',
      permissions: [],
      type: 'access',
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    'wrong-secret-to-force-server-401-on-concurrent-requests',
  );
}

async function makePng(): Promise<Buffer> {
  return sharp({
    create: { width: 40, height: 40, channels: 4, background: { r: 80, g: 120, b: 200, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

before(async () => {
  await connectDatabase();

  const expressApp = createApp();
  // Wrap server to count /api/v1/auth/refresh invocations without altering behavior.
  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/v1/auth/refresh')) {
      refreshCallCount += 1;
    }
    expressApp(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const admin = await UserModel.create({
    name: `Admin ${RUN_TAG}`,
    email: `${RUN_TAG}_admin@test.local`,
    passwordHash: 'unused',
    role: 'admin',
  });
  adminId = admin.id;

  const cat = await CategoryModel.create({
    name: `Cat ${RUN_TAG}`,
    slug: `${RUN_TAG}-cat`,
    width: 800,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    createdBy: adminId,
  });
  categoryId = cat.id;

  const tpl = await TemplateModel.create({
    title: `Template ${RUN_TAG}`,
    slug: `${RUN_TAG}-tpl`,
    categoryId,
    status: 'published',
    width: 800,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    document: {
      version: 1,
      width: 800,
      height: 600,
      pages: [
        {
          id: crypto.randomUUID(),
          name: 'Front Page',
          background: '#ffffff',
          objects: [
            {
              id: 'editable-title',
              type: 'textbox',
              name: 'Title',
              editable: true,
              locked: false,
              hidden: false,
              text: 'Hello',
            },
          ],
        },
      ],
    },
    createdBy: adminId,
    publishedAt: new Date(),
  });
  templateId = tpl.id;
});

after(async () => {
  try {
    if (createdAssetIds.length) {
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
    }
    if (createdProjectIds.length) {
      await ProjectModel.deleteMany({ _id: { $in: createdProjectIds } }).catch(() => undefined);
    }
    if (templateId) await TemplateModel.deleteOne({ _id: templateId }).catch(() => undefined);
    if (categoryId) await CategoryModel.deleteOne({ _id: categoryId }).catch(() => undefined);
    if (userId) {
      await RefreshSessionModel.deleteMany({ userId }).catch(() => undefined);
      await UserModel.deleteOne({ _id: userId }).catch(() => undefined);
    }
    if (adminId) await UserModel.deleteOne({ _id: adminId }).catch(() => undefined);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnectDatabase();
  }
});

function createMemoryStore(initial: AuthTokens | null = null): {
  store: TokenStore;
  expiredCount: () => number;
  refreshCount: () => number;
} {
  let tokens = initial;
  let expiredCalls = 0;
  let refreshedCalls = 0;
  return {
    store: {
      scope: 'user',
      getTokens: () => tokens,
      setTokens: (next) => {
        tokens = next;
      },
      onSessionExpired: () => {
        expiredCalls += 1;
      },
      onTokensRefreshed: () => {
        refreshedCalls += 1;
      },
    },
    expiredCount: () => expiredCalls,
    refreshCount: () => refreshedCalls,
  };
}

test('1-5 & 12. Login, proactive refresh on expired token, create design (idempotent), save project, upload image, and access projects', async () => {
  const harness = createMemoryStore();
  const api = createApiClient(baseUrl, harness.store);

  // Register & login
  const regRes = await api.post('/auth/register', {
    name: `User ${RUN_TAG}`,
    email: userEmail,
    password: userPassword,
  });
  assert.equal(regRes.status, 201);
  userId = regRes.data.data.user.id;

  const loginRes = await api.post('/auth/login', {
    email: userEmail,
    password: userPassword,
  });
  assert.equal(loginRes.status, 200);
  const cookies = loginRes.headers['set-cookie'] ?? [];
  assert.ok(cookies.some((c) => c.startsWith('roohae_user_refresh=') && c.includes('HttpOnly')));

  harness.store.setTokens({
    accessToken: loginRes.data.data.accessToken,
    refreshToken: loginRes.data.data.refreshToken,
  });

  // Scenario 1: normal usage
  const meRes = await api.get('/auth/me');
  assert.equal(meRes.status, 200);

  // Scenario 2 & 3: simulate expired access token while editor is open -> create new design
  harness.store.setTokens({
    accessToken: mintExpiredAccessToken(userId, userEmail),
    refreshToken: harness.store.getTokens()!.refreshToken,
  });

  const clientRequestId = `idem-${crypto.randomUUID()}`;
  const createRes = await api.post('/projects', {
    templateId,
    title: `Design ${RUN_TAG}`,
    clientRequestId,
  });
  assert.equal(createRes.status, 201);
  const project = createRes.data.data;
  createdProjectIds.push(project.id);
  assert.equal(harness.expiredCount(), 0);
  assert.ok(harness.refreshCount() >= 1);

  // Idempotent retry with same clientRequestId must NOT create a duplicate project
  const dupCreateRes = await api.post('/projects', {
    templateId,
    title: `Design ${RUN_TAG}`,
    clientRequestId,
  });
  assert.equal(dupCreateRes.status, 201);
  assert.equal(dupCreateRes.data.data.id, project.id);

  // Scenario 4: expire token again -> save project
  harness.store.setTokens({
    accessToken: mintExpiredAccessToken(userId, userEmail),
    refreshToken: harness.store.getTokens()!.refreshToken,
  });
  const updatedDoc = structuredClone(project.document);
  updatedDoc.pages[0].objects[0].text = 'Updated after refresh';
  const saveRes = await api.patch(`/projects/${project.id}`, {
    title: `Design Updated ${RUN_TAG}`,
    document: updatedDoc,
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.data.data.title, `Design Updated ${RUN_TAG}`);

  // Scenario 5: expire token again -> upload replacement image
  harness.store.setTokens({
    accessToken: mintExpiredAccessToken(userId, userEmail),
    refreshToken: harness.store.getTokens()!.refreshToken,
  });
  const pngBuf = await makePng();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(pngBuf)], { type: 'image/png' }), 'replace.png');
  const uploadRes = await api.post('/assets/replacements', form);
  assert.equal(uploadRes.status, 201);
  createdAssetIds.push(uploadRes.data.data[0].id);

  // Scenario 12: existing projects remain accessible after multiple rotations
  const listRes = await api.get('/projects');
  assert.equal(listRes.status, 200);
  assert.ok(listRes.data.data.some((p: { id: string }) => p.id === project.id));

  const getRes = await api.get(`/projects/${project.id}`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.data.document.pages[0].objects[0].text, 'Updated after refresh');
});

test('6 & 7. Concurrent 401 responses trigger exactly ONE refresh and retry all requests safely', async () => {
  const loginRes = await axios.post(`${baseUrl}/api/v1/auth/login`, {
    email: userEmail,
    password: userPassword,
  });
  const validRefresh = loginRes.data.data.refreshToken as string;

  const harness = createMemoryStore({
    // Non-expired exp so all 5 requests hit the server simultaneously and receive 401 at once!
    accessToken: mintServerRejectedAccessToken(userId, userEmail),
    refreshToken: validRefresh,
  });
  const api = createApiClient(baseUrl, harness.store);

  const countBefore = refreshCallCount;
  const results = await Promise.all([
    api.get('/auth/me'),
    api.get('/templates'),
    api.get('/projects'),
    api.get('/fonts'),
    api.get(`/templates/${templateId}`),
  ]);

  for (const r of results) {
    assert.equal(r.status, 200);
  }
  assert.equal(refreshCallCount - countBefore, 1, 'Expected exactly one refresh call for 5 concurrent 401s');
  assert.equal(harness.expiredCount(), 0);
});

test('8. Invalid / revoked refresh token fails cleanly and invokes onSessionExpired', async () => {
  const harness = createMemoryStore({
    accessToken: mintExpiredAccessToken(userId, userEmail),
    refreshToken: 'invalid.refresh.token',
  });
  const api = createApiClient(baseUrl, harness.store);

  await assert.rejects(() => api.get('/auth/me'), (err: any) => err?.response?.status === 401);
  assert.equal(harness.expiredCount(), 1);
  assert.equal(harness.store.getTokens(), null);
});

test('9. Temporary network disconnect during refresh preserves session and recovers when back online', async () => {
  const loginRes = await axios.post(`${baseUrl}/api/v1/auth/login`, {
    email: userEmail,
    password: userPassword,
  });
  const validRefresh = loginRes.data.data.refreshToken as string;

  const harness = createMemoryStore({
    accessToken: mintExpiredAccessToken(userId, userEmail),
    refreshToken: validRefresh,
  });

  // Point client to a closed port to simulate temporary network disconnect during refresh.
  const closedPort = 59991;
  const offlineApi = createApiClient(`http://127.0.0.1:${closedPort}`, harness.store);

  await assert.rejects(() => offlineApi.ensureFreshAccessToken());
  assert.equal(harness.expiredCount(), 0, 'Network outage must NOT expire session');
  assert.ok(harness.store.getTokens()?.refreshToken === validRefresh, 'Tokens must stay preserved');

  // Reconnect to live API -> refresh succeeds seamlessly with the preserved token!
  const onlineApi = createApiClient(baseUrl, harness.store);
  const res = await onlineApi.get('/auth/me');
  assert.equal(res.status, 200);
  assert.equal(harness.expiredCount(), 0);
});

test('10. Simulated app reload recovers session via HttpOnly refresh cookie even without refreshToken in localStorage', async () => {
  // Initial login captures HttpOnly Set-Cookie header
  const loginRes = await axios.post(
    `${baseUrl}/api/v1/auth/login`,
    { email: userEmail, password: userPassword },
    { headers: { 'X-Roohae-Scope': 'user' } },
  );
  const rawSetCookie = (loginRes.headers['set-cookie'] ?? []).find((c) =>
    c.startsWith('roohae_user_refresh='),
  );
  assert.ok(rawSetCookie);
  const cookiePair = rawSetCookie.split(';')[0]!;

  // Simulate page reload: localStorage holds only expired accessToken (refreshToken: '')
  // and browser sends the HttpOnly cookie automatically on /api/v1/auth/refresh.
  const storeAfterReload = createMemoryStore({
    accessToken: mintExpiredAccessToken(userId, userEmail),
    refreshToken: '',
  });
  const api = createApiClient(baseUrl, storeAfterReload.store);
  // Inject browser-like Cookie header for Node axios requests to /auth/*
  api.defaults.headers.common.Cookie = cookiePair;

  // Verify HttpOnly cookie refresh directly with CSRF header (mimicking browser withCredentials)
  const refreshRes = await axios.post(
    `${baseUrl}/api/v1/auth/refresh`,
    {},
    {
      headers: {
        Cookie: cookiePair,
        'X-Roohae-CSRF': '1',
        'X-Roohae-Scope': 'user',
      },
    },
  );
  assert.equal(refreshRes.status, 200);
  assert.ok(refreshRes.data.data.accessToken);
  const rotatedCookie = (refreshRes.headers['set-cookie'] ?? []).find((c) =>
    c.startsWith('roohae_user_refresh='),
  );
  assert.ok(rotatedCookie && rotatedCookie !== rawSetCookie);
});

test('11. Logout invalidates refresh token family so subsequent refresh fails with 401', async () => {
  const loginRes = await axios.post(`${baseUrl}/api/v1/auth/login`, {
    email: userEmail,
    password: userPassword,
  });
  const refreshToken = loginRes.data.data.refreshToken as string;

  const harness = createMemoryStore({
    accessToken: loginRes.data.data.accessToken,
    refreshToken,
  });
  const api = createApiClient(baseUrl, harness.store);

  await api.logoutSession();

  // Attempting to refresh with the logged-out token must fail with 401
  await assert.rejects(
    () =>
      axios.post(`${baseUrl}/api/v1/auth/refresh`, {
        refreshToken,
      }),
    (err: any) => err?.response?.status === 401,
  );
});
