/**
 * FILE PURPOSE:
 * Express application factory and global middleware pipeline setup.
 *
 * MAIN RESPONSIBILITY:
 * Configures Helmet security headers, CORS origins, gzip compression, JSON body limits (30mb for canvas documents),
 * API rate limiting, GridFS-backed legacy /uploads compatibility routing, /health check, and /api/v1 router mounting.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/server.ts (invokes createApp() to instantiate server)
 * - apps/api/src/routes.ts (mounts /api/v1 route tree)
 * - apps/api/src/storage/gridfs.storage.ts (streams GridFS objects)
 * - apps/admin & apps/user (clients connecting through CORS and rate limit gates)
 */

import crypto from 'node:crypto';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env';
import { ApiError } from './lib/errors';
import { asyncHandler } from './lib/http';
import { logger } from './lib/logger';
import { errorHandler, notFoundHandler } from './middlewares/error.middleware';
import { AssetModel } from './modules/assets/asset.model';
import { streamAssetContent } from './modules/assets/assets.routes';
import { FontModel } from './modules/fonts/font.model';
import { apiRouter } from './routes';
import { getStorage } from './storage';

// EXPRESS APPLICATION FACTORY:
// Constructs and configures the Express web application with all security and routing middleware.
export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(
    cors({
      origin: env.CORS_ORIGINS.filter((o) => o !== '*'),
      credentials: true,
      exposedHeaders: ['ETag', 'Content-Length', 'Content-Type', 'X-Request-Id'],
    }),
  );
  app.use((req: Request, res: Response, next: NextFunction) => {
    const incomingId = req.header('x-request-id');
    const reqId =
      incomingId && /^[a-zA-Z0-9_-]{4,64}$/.test(incomingId)
        ? incomingId
        : crypto.randomBytes(8).toString('hex');
    (req as Request & { reqId?: string }).reqId = reqId;
    res.setHeader('X-Request-Id', reqId);
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      if (durationMs >= 750 || res.statusCode >= 500) {
        logger.warn(
          {
            reqId,
            method: req.method,
            path: req.path,
            status: res.statusCode,
            durationMs: Math.round(durationMs),
          },
          res.statusCode >= 500 ? 'Request failed' : 'Slow API request',
        );
      }
    });
    next();
  });
  app.use(compression());
  app.use(cookieParser());
  // Design documents can be large; thumbnails arrive as data URLs.
  app.use(express.json({ limit: '30mb' }));

  app.use(
    '/api',
    rateLimit({ windowMs: 60_000, limit: 600, standardHeaders: 'draft-7', legacyHeaders: false }),
  );

  // Backward-compatible /uploads/* resolver backed strictly by MongoDB GridFS (no local filesystem reads).
  app.get(
    '/uploads/*',
    asyncHandler(async (req: Request, res: Response, next: NextFunction) => {
      const storageKey = decodeURIComponent(req.path.replace(/^\/uploads\//, ''));
      if (!storageKey || storageKey.includes('..')) {
        throw ApiError.notFound('File');
      }

      const asset = await AssetModel.findOne({
        $or: [{ key: storageKey }, { 'variants.key': storageKey }],
      }).exec();

      if (asset) {
        const variant = asset.variants.find((v) => v.key === storageKey)?.name;
        await streamAssetContent(req, res, next, asset, variant);
        return;
      }

      const storage = getStorage();
      const font = await FontModel.findOne({ 'faces.key': storageKey }).exec();
      const fontFace = font?.faces.find((f) => f.key === storageKey);
      const fileInfo = fontFace?.gridFsFileId
        ? await storage.findFileById(fontFace.gridFsFileId)
        : await storage.findFileByKey(storageKey);

      if (!fileInfo) {
        throw ApiError.notFound('File');
      }

      const etag = fileInfo.sha256 ? `"${fileInfo.sha256}"` : undefined;
      if (etag && req.headers['if-none-match'] === etag) {
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.status(304).end();
        return;
      }

      res.setHeader('Content-Type', fontFace?.mimeType || fileInfo.contentType);
      res.setHeader('Content-Length', String(fileInfo.sizeBytes));
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (etag) res.setHeader('ETag', etag);

      const stream = storage.openDownloadStream(fileInfo.fileId);
      stream.on('error', (err) => {
        if (!res.headersSent) next(err);
        else res.destroy(err);
      });
      stream.pipe(res);
    }),
  );

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', uptime: process.uptime() });
  });

  app.use('/api/v1', apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
