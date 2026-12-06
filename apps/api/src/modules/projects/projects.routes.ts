/**
 * FILE PURPOSE:
 * Express route declarations for user design projects.
 *
 * MAIN RESPONSIBILITY:
 * Exposes endpoints for listing user projects, loading a project by ID,
 * cloning a published template into a user project (POST /), saving updates (PATCH /:id),
 * and deleting a project (DELETE /:id). All endpoints require authentication and enforce ownership.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/routes.ts (mounts projectsRoutes at /api/v1/projects)
 * - apps/api/src/modules/projects/projects.service.ts (business logic and ownership validation)
 * - apps/user frontend (project list, editor save/load flows)
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  createProjectSchema,
  renameProjectSchema,
  syncProjectThumbnailSchema,
  syncTemplateVersionSchema,
  updateProjectSchema,
} from '@roohae/shared';
import { requireAuth } from '../../middlewares/auth.middleware';
import { validate } from '../../middlewares/validate.middleware';
import { asyncHandler, buildMeta, created, ok, parsePagination } from '../../lib/http';
import { projectsService } from './projects.service';

export const projectsRoutes = Router();

projectsRoutes.use(requireAuth);

projectsRoutes.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const params = parsePagination(req, '-lastEditedAt');
    const { items, total } = await projectsService.paginate(req.auth!.userId, params);
    ok(res, items, buildMeta(params.page, params.limit, total));
  }),
);

projectsRoutes.get(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    const project = await projectsService.getOwned(req.auth!.userId, req.params.id!);
    ok(res, projectsService.serialize(project, req.auth!.userId));
  }),
);

projectsRoutes.get(
  '/:id/sync-status',
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.getSyncStatus(req.auth!.userId, req.params.id!));
  }),
);

projectsRoutes.post(
  '/:id/sync',
  validate(syncTemplateVersionSchema),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.syncToLatestVersion(req.auth!.userId, req.params.id!, req.body));
  }),
);

projectsRoutes.post(
  '/:id/sync-template-version',
  validate(syncTemplateVersionSchema),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.syncToLatestVersion(req.auth!.userId, req.params.id!, req.body));
  }),
);

projectsRoutes.get(
  '/:id/merge-preview',
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.previewTemplateMerge(req.auth!.userId, req.params.id!));
  }),
);

projectsRoutes.post(
  '/:id/merge-template',
  validate(syncTemplateVersionSchema),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.applyTemplateMerge(req.auth!.userId, req.params.id!, req.body));
  }),
);

projectsRoutes.post(
  '/',
  validate(createProjectSchema),
  asyncHandler(async (req: Request, res: Response) => {
    created(res, await projectsService.createFromTemplate(req.auth!.userId, req.body));
  }),
);

projectsRoutes.patch(
  '/:id',
  validate(updateProjectSchema),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.update(req.auth!.userId, req.params.id!, req.body));
  }),
);

projectsRoutes.patch(
  '/:id/rename',
  validate(renameProjectSchema),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.rename(req.auth!.userId, req.params.id!, req.body));
  }),
);

projectsRoutes.patch(
  '/:id/thumbnail',
  validate(syncProjectThumbnailSchema),
  asyncHandler(async (req: Request, res: Response) => {
    ok(res, await projectsService.syncThumbnail(req.auth!.userId, req.params.id!, req.body));
  }),
);

projectsRoutes.delete(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    await projectsService.remove(req.auth!.userId, req.params.id!);
    ok(res, { deleted: true });
  }),
);
