/**
 * FILE PURPOSE:
 * Automated reproduction tests for the 5-minute autosave stall, leave-and-reopen
 * failure, token-expiry refresh during save, network disconnection recovery,
 * StrictMode/editor reconstruction, and 30–60 minute long-session persistence.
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
import { TemplateModel } from '../modules/templates/template.model';
import { UserModel } from '../modules/users/user.model';
import type { AuthTokens, DesignDocument } from '@roohae/shared';
import { createApiClient } from '../../../../packages/ui/src/lib/api';
import {
  SaveController,
  type SaveDiagnosticEvent,
} from '../../../../packages/ui/src/lib/save-controller';

const RUN_TAG = `repro_5m_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForSaved(ctrl: SaveController, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = ctrl.getSnapshot();
    if (snap.status === 'saved' && !snap.isSaving && !snap.isDirty) return;
    if (snap.status === 'error' && snap.lifecycleState === 'FAILED') {
      throw new Error(`Save failed: ${snap.lastError}`);
    }
    await sleep(30);
  }
  throw new Error(`Timed out waiting for saved state (current: ${ctrl.getSnapshot().status}/${ctrl.getSnapshot().lifecycleState})`);
}

let server: http.Server;
let apiOrigin = '';
let adminId = '';
let adminEmail = '';
let categoryId = '';
let templateId = '';

function buildDoc(frontText: string, backText = 'Back Page Default', bg = '#FFFFFF'): DesignDocument {
  return {
    version: 1,
    width: 1050,
    height: 600,
    pages: [
      {
        id: 'front',
        name: 'Front',
        background: bg,
        objects: [
          {
            id: 'front-h1',
            type: 'textbox',
            name: 'Heading',
            editable: true,
            locked: false,
            hidden: false,
            left: 120,
            top: 100,
            width: 500,
            height: 80,
            scaleX: 1,
            scaleY: 1,
            angle: 0,
            opacity: 1,
            text: frontText,
            fontFamily: 'Inter',
            fontSize: 42,
            fill: '#1F1F1F',
          },
        ],
      },
      {
        id: 'back',
        name: 'Back',
        background: '#FAF6F0',
        objects: [
          {
            id: 'back-note',
            type: 'textbox',
            name: 'Back Note',
            editable: true,
            locked: false,
            hidden: false,
            left: 140,
            top: 160,
            width: 480,
            height: 70,
            scaleX: 1,
            scaleY: 1,
            angle: 0,
            opacity: 1,
            text: backText,
            fontFamily: 'Inter',
            fontSize: 28,
            fill: '#4A4A4A',
          },
        ],
      },
    ],
  };
}

async function loginAdminSession() {
  const res = await fetch(`${apiOrigin}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Roohae-Scope': 'admin' },
    body: JSON.stringify({ email: adminEmail, password: 'Password123!' }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { data: { accessToken: string; refreshToken: string } };
  return { accessToken: json.data.accessToken, refreshToken: json.data.refreshToken };
}

before(async () => {
  await connectDatabase();
  const app = createApp();
  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address() as AddressInfo;
  apiOrigin = `http://127.0.0.1:${addr.port}`;

  adminEmail = `${RUN_TAG}_admin@test.local`;
  const admin = await UserModel.create({
    name: '5m Repro Admin',
    email: adminEmail,
    passwordHash: await bcrypt.hash('Password123!', 10),
    role: 'admin',
    permissions: ['*'],
    isActive: true,
  });
  adminId = admin.id;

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

  const tpl = await TemplateModel.create({
    title: `${RUN_TAG} Template`,
    slug: `${RUN_TAG}-template`,
    categoryId: cat._id,
    width: 1050,
    height: 600,
    unit: 'px',
    orientation: 'landscape',
    status: 'draft',
    revision: 0,
    createdBy: admin._id,
    document: buildDoc('Initial Server Text'),
  });
  templateId = tpl.id;
});

after(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
  if (templateId) await TemplateModel.deleteOne({ _id: templateId }).catch(() => {});
  if (categoryId) await CategoryModel.deleteOne({ _id: categoryId }).catch(() => {});
  await RefreshSessionModel.deleteMany({ userId: adminId }).catch(() => {});
  if (adminId) await UserModel.deleteOne({ _id: adminId }).catch(() => {});
  await disconnectDatabase();
});

test('Scenario A & C: 5-minute and 15-minute same-page editing across token expiry + refresh saves to MongoDB', async () => {
  let tokens: AuthTokens | null = await loginAdminSession();
  let refreshCount = 0;

  const client = createApiClient(apiOrigin, {
    scope: 'admin',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onTokensRefreshed: () => { refreshCount++; },
    onSessionExpired: () => assert.fail('Session must not expire during valid refresh'),
  });

  const diagEvents: SaveDiagnosticEvent[] = [];
  let currentDoc = buildDoc('Initial Server Text');

  const controller = new SaveController({
    documentId: templateId,
    documentType: 'template',
    debounceMs: 25,
    maxWaitMs: 80,
    handlers: {
      onDiagnostic: (ev) => diagEvents.push(ev),
      performSave: async ({ expectedRevision, correlationId }) => {
        const res = await client.patch(`/templates/${templateId}`, {
          document: currentDoc,
          ...(expectedRevision !== null ? { expectedRevision } : {}),
        }, { headers: { 'X-Correlation-Id': correlationId } });
        return { revision: res.data.data.revision, updatedAt: res.data.data.updatedAt };
      },
    },
  });

  const initialGet = await client.get(`/templates/${templateId}`);
  controller.syncServerRevision(initialGet.data.data.revision);

  // Minute 0: initial edit -> autosave
  currentDoc = buildDoc('Minute 0 Edit');
  controller.markDirty();
  await waitForSaved(controller);
  assert.equal(controller.getSnapshot().status, 'saved');
  assert.equal(controller.getSnapshot().serverRevision, 1);

  // Advance simulated session past 5 minutes and 15 minutes (access JWT expired)
  const expiredAccess = jwt.sign(
    { sub: adminId, email: adminEmail, role: 'admin', permissions: ['*'], type: 'access' },
    env.JWT_ACCESS_SECRET,
    { expiresIn: -300 },
  );
  tokens = { accessToken: expiredAccess, refreshToken: tokens!.refreshToken };

  // Minute 5+ / 15+: make another edit -> proactive/reactive refresh + autosave succeeds
  currentDoc = buildDoc('Minute 15 Post-Expiry Edit');
  controller.markDirty();
  await waitForSaved(controller);

  assert.equal(controller.getSnapshot().status, 'saved');
  assert.equal(controller.getSnapshot().serverRevision, 2);
  assert.ok(refreshCount >= 1, 'Expired token must trigger automatic refresh');

  // Reload from MongoDB API and confirm latest persisted design
  const reloaded = await client.get(`/templates/${templateId}`);
  assert.equal(reloaded.data.data.revision, 2);
  assert.equal(reloaded.data.data.document.pages[0].objects[0].text, 'Minute 15 Post-Expiry Edit');
  assert.ok(diagEvents.some((e) => e.state === 'SAVED' && e.correlationId));

  controller.destroy();
});

test('Scenario B & E: Leave and reopen template creates fresh SaveController + preserves saving after disposal', async () => {
  let tokens: AuthTokens | null = await loginAdminSession();
  const client = createApiClient(apiOrigin, {
    scope: 'admin',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onSessionExpired: () => assert.fail('Unexpected session expiration'),
  });

  // Session 1: open -> edit -> autosave -> leave (destroy)
  let doc1 = buildDoc('Session 1 Edit');
  const ctrl1 = new SaveController({
    documentId: templateId,
    documentType: 'template',
    debounceMs: 20,
    maxWaitMs: 60,
    handlers: {
      performSave: async ({ expectedRevision }) => {
        const res = await client.patch(`/templates/${templateId}`, {
          document: doc1,
          expectedRevision,
        });
        return { revision: res.data.data.revision };
      },
    },
  });
  const server1 = await client.get(`/templates/${templateId}`);
  ctrl1.syncServerRevision(server1.data.data.revision);
  ctrl1.markDirty();
  await waitForSaved(ctrl1);
  assert.equal(ctrl1.getSnapshot().status, 'saved');
  const session1Id = ctrl1.getSnapshot().sessionId;
  ctrl1.destroy();
  assert.equal(ctrl1.isDisposed(), true);

  // Session 2 (reopen same template): fresh SaveController + fresh server fetch
  const server2 = await client.get(`/templates/${templateId}`);
  let doc2 = buildDoc('Session 2 Reopened Manual Save', 'Session 2 Back Text');
  const ctrl2 = new SaveController({
    documentId: templateId,
    documentType: 'template',
    debounceMs: 20,
    maxWaitMs: 60,
    handlers: {
      performSave: async ({ expectedRevision }) => {
        const res = await client.patch(`/templates/${templateId}`, {
          document: doc2,
          expectedRevision,
        });
        return { revision: res.data.data.revision };
      },
    },
  });
  assert.equal(ctrl2.isDisposed(), false);
  assert.notEqual(ctrl2.getSnapshot().sessionId, session1Id);

  ctrl2.syncServerRevision(server2.data.data.revision);
  ctrl2.markDirty();
  const manualOk = await ctrl2.flush({ manual: true, withThumbnail: true });
  assert.equal(manualOk, true);
  assert.equal(ctrl2.getSnapshot().status, 'saved');
  assert.equal(ctrl2.getSnapshot().serverRevision, server2.data.data.revision + 1);

  // Reload and verify MongoDB matches Session 2 edit
  const reloaded = await client.get(`/templates/${templateId}`);
  assert.equal(reloaded.data.data.document.pages[0].objects[0].text, 'Session 2 Reopened Manual Save');
  assert.equal(reloaded.data.data.document.pages[1].objects[0].text, 'Session 2 Back Text');
  ctrl2.destroy();
});

test('Scenario D: Network disconnect during save recovers cleanly when reconnected', async () => {
  let tokens: AuthTokens | null = await loginAdminSession();
  const client = createApiClient(apiOrigin, {
    scope: 'admin',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onSessionExpired: () => assert.fail('Network outage must not invalidate session'),
  });

  let networkDown = true;
  const current = await client.get(`/templates/${templateId}`);
  const expectedStartRev = current.data.data.revision as number;
  const latestDoc = buildDoc('Saved After Network Reconnect');

  const ctrl = new SaveController({
    documentId: templateId,
    documentType: 'template',
    debounceMs: 15,
    maxWaitMs: 50,
    retryDelaysMs: [20, 40],
    handlers: {
      isOffline: () => networkDown,
      performSave: async ({ expectedRevision }) => {
        if (networkDown) throw new Error('Simulated offline');
        const res = await client.patch(`/templates/${templateId}`, {
          document: latestDoc,
          expectedRevision,
        });
        return { revision: res.data.data.revision };
      },
    },
  });

  ctrl.syncServerRevision(expectedStartRev);
  ctrl.setOffline(true);
  ctrl.markDirty();
  await sleep(60);
  assert.equal(ctrl.getSnapshot().status, 'offline');
  assert.equal(ctrl.getSnapshot().lifecycleState, 'OFFLINE');
  assert.equal(ctrl.getSnapshot().isDirty, true);

  networkDown = false;
  ctrl.setOffline(false);
  await waitForSaved(ctrl);

  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(ctrl.getSnapshot().serverRevision, expectedStartRev + 1);
  const reloaded = await client.get(`/templates/${templateId}`);
  assert.equal(reloaded.data.data.document.pages[0].objects[0].text, 'Saved After Network Reconnect');
  ctrl.destroy();
});

test('Scenario F: 30–60 minute long-session simulation (Front/Back edits, refreshes, visibility, reopen)', async () => {
  let tokens: AuthTokens | null = await loginAdminSession();
  const client = createApiClient(apiOrigin, {
    scope: 'admin',
    getTokens: () => tokens,
    setTokens: (t) => { tokens = t; },
    onSessionExpired: () => assert.fail('Session must stay alive'),
  });

  const startTpl = await client.get(`/templates/${templateId}`);
  let activeRev = startTpl.data.data.revision as number;
  let doc = buildDoc('Long Session Start', 'Back Start');

  const ctrl = new SaveController({
    documentId: templateId,
    documentType: 'template',
    debounceMs: 10,
    maxWaitMs: 30,
    retryDelaysMs: [15, 25],
    handlers: {
      performSave: async ({ expectedRevision }) => {
        const res = await client.patch(`/templates/${templateId}`, {
          document: doc,
          expectedRevision,
        });
        activeRev = res.data.data.revision;
        return { revision: activeRev };
      },
    },
  });
  ctrl.syncServerRevision(activeRev);

  for (let step = 1; step <= 24; step++) {
    // Simulate periodic 15m token expirations at steps 8 and 16
    if (step === 8 || step === 16) {
      const expired = jwt.sign(
        { sub: adminId, email: adminEmail, role: 'admin', permissions: ['*'], type: 'access' },
        env.JWT_ACCESS_SECRET,
        { expiresIn: -60 },
      );
      tokens = { accessToken: expired, refreshToken: tokens!.refreshToken };
    }

    doc = buildDoc(`Long Step ${step} Front`, `Long Step ${step} Back`, step % 2 === 0 ? '#FAF5EE' : '#FFFFFF');
    ctrl.markDirty();

    if (step % 6 === 0) {
      // Simulate visibility restore + manual flush
      ctrl.retryIfNeeded();
      await ctrl.flush({ manual: true, withThumbnail: true });
    } else if (step % 3 === 0) {
      await sleep(45);
    }
  }

  await ctrl.flush({ manual: true, withThumbnail: true });
  assert.equal(ctrl.getSnapshot().status, 'saved');
  assert.equal(ctrl.getSnapshot().hasUnsavedChanges, false);
  ctrl.destroy();

  // Reopen and verify exact final revision in MongoDB
  const finalRead = await client.get(`/templates/${templateId}`);
  assert.equal(finalRead.data.data.revision, activeRev);
  assert.equal(finalRead.data.data.document.pages[0].objects[0].text, 'Long Step 24 Front');
  assert.equal(finalRead.data.data.document.pages[1].objects[0].text, 'Long Step 24 Back');
});
