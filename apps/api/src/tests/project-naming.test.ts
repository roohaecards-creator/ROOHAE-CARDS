/**
 * FILE PURPOSE:
 * Automated tests for Independent User Design Naming System (Tests 1–10):
 * default "<Template> Copy" naming, rename isolation across users & Admin Templates,
 * My Designs persistence, and duplicate project prevention via clientRequestId.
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
import { CategoryModel } from '../modules/categories/category.model';
import { ProjectModel } from '../modules/projects/project.model';
import { TemplateModel } from '../modules/templates/template.model';
import { TemplateVersionModel } from '../modules/templates/template-version.model';
import { UserModel } from '../modules/users/user.model';
import type { DesignDocument } from '@roohae/shared';

const RUN_TAG = `prj_name_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;

let server: http.Server;
let apiOrigin = '';
let adminId = '';
let userAId = '';
let userBId = '';
let adminToken = '';
let userAToken = '';
let userBToken = '';
let categoryId = '';
let templateId = '';
const createdProjectIds: string[] = [];

const baseDoc: DesignDocument = {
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
          id: 'heading-1',
          type: 'textbox',
          name: 'Heading',
          editable: true,
          locked: false,
          hidden: false,
          left: 80,
          top: 80,
          width: 400,
          height: 60,
          angle: 0,
          scaleX: 1,
          scaleY: 1,
          opacity: 1,
          text: 'Hello',
          fontFamily: 'Plus Jakarta Sans',
          fontSize: 28,
          fontWeight: 600,
          fontStyle: 'normal',
          textAlign: 'left',
          fill: '#222222',
          lineHeight: 1.2,
          charSpacing: 0,
        },
      ],
    },
  ],
};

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
  const userA = await UserModel.create({
    name: `UserA ${RUN_TAG}`,
    email: `usera-${RUN_TAG}@roohae.test`,
    passwordHash: hash,
    role: 'user',
    isActive: true,
  });
  const userB = await UserModel.create({
    name: `UserB ${RUN_TAG}`,
    email: `userb-${RUN_TAG}@roohae.test`,
    passwordHash: hash,
    role: 'user',
    isActive: true,
  });
  adminId = admin.id;
  userAId = userA.id;
  userBId = userB.id;
  adminToken = signAccessToken(adminId, admin.email, 'admin', ['*']);
  userAToken = signAccessToken(userAId, userA.email, 'user', []);
  userBToken = signAccessToken(userBId, userB.email, 'user', []);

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

  const tpl = await apiJson('POST', '/templates', adminToken, {
    title: 'Javix - Sample',
    categoryId,
    width: 3.5,
    height: 2,
    unit: 'in',
    orientation: 'landscape',
  });
  assert.equal(tpl.status, 201);
  templateId = tpl.json.data.id;
  await apiJson('PATCH', `/templates/${templateId}`, adminToken, { document: baseDoc });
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
    await UserModel.deleteMany({ _id: { $in: [adminId, userAId, userBId].filter(Boolean) } }).exec();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnectDatabase();
  }
});

test('Tests 1–10: Independent default naming, rename isolation across users & templates, My Designs persistence, and duplicate prevention', async () => {
  // 1 & 2 & 10: User A creates a design from "Javix - Sample" with clientRequestId (duplicate prevention)
  const reqId = `req-${RUN_TAG}-a`;
  const [createA1, createA2] = await Promise.all([
    apiJson('POST', '/projects', userAToken, { templateId, clientRequestId: reqId }),
    apiJson('POST', '/projects', userAToken, { templateId, clientRequestId: reqId }),
  ]);
  assert.equal(createA1.status, 201);
  assert.equal(createA2.status, 201);
  assert.equal(createA1.json.data.id, createA2.json.data.id);
  const projectAId = createA1.json.data.id;
  createdProjectIds.push(projectAId);
  assert.equal(createA1.json.data.title, 'Javix - Sample Copy');

  // 6: User B creates an independent project from the same template
  const createB = await apiJson('POST', '/projects', userBToken, {
    templateId,
    clientRequestId: `req-${RUN_TAG}-b`,
  });
  assert.equal(createB.status, 201);
  const projectBId = createB.json.data.id;
  createdProjectIds.push(projectBId);
  assert.notEqual(projectAId, projectBId);
  assert.equal(createB.json.data.title, 'Javix - Sample Copy');

  // Empty title validation rejected 422
  const emptyRename = await apiJson('PATCH', `/projects/${projectAId}/rename`, userAToken, {
    title: '   ',
  });
  assert.equal(emptyRename.status, 422);

  // 3 & 4: User A renames their project to "My Visiting Card"
  const renamedA = await apiJson('PATCH', `/projects/${projectAId}/rename`, userAToken, {
    title: 'My Visiting Card',
    expectedRevision: createA1.json.data.revision,
  });
  assert.equal(renamedA.status, 200);
  assert.equal(renamedA.json.data.title, 'My Visiting Card');

  const dbA = await ProjectModel.findById(projectAId).lean();
  assert.equal(dbA?.title, 'My Visiting Card');

  // 5: Admin Template title remains "Javix - Sample"
  const dbTpl = await TemplateModel.findById(templateId).lean();
  assert.equal(dbTpl?.title, 'Javix - Sample');

  // 7: User B's project is unaffected, and User A cannot rename User B's project or Admin template
  const dbB = await ProjectModel.findById(projectBId).lean();
  assert.equal(dbB?.title, 'Javix - Sample Copy');

  const crossUserRename = await apiJson('PATCH', `/projects/${projectBId}/rename`, userAToken, {
    title: 'Hijacked',
  });
  assert.equal(crossUserRename.status, 404);

  const userRenameTemplate = await apiJson('PATCH', `/templates/${templateId}`, userAToken, {
    title: 'Hijacked Template',
  });
  assert.equal(userRenameTemplate.status, 403);

  // 8 & 9: Refresh (GET /projects/:id) & My Designs (GET /projects) preserve "My Visiting Card"
  const reopenA = await apiJson('GET', `/projects/${projectAId}`, userAToken);
  assert.equal(reopenA.status, 200);
  assert.equal(reopenA.json.data.title, 'My Visiting Card');

  const myDesignsA = await apiJson('GET', '/projects', userAToken);
  assert.equal(myDesignsA.status, 200);
  const cardA = myDesignsA.json.data.find((p: any) => p.id === projectAId);
  assert.equal(cardA?.title, 'My Visiting Card');
});
