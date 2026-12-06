/**
 * FILE PURPOSE:
 * Global error interception and 404 Not Found fallback middleware.
 *
 * MAIN RESPONSIBILITY:
 * Catches operational ApiErrors, Zod validation errors, and Multer file upload errors,
 * serializing them into standard ApiFailure { success: false, error } envelopes while shielding internal server traces in production.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/app.ts (registered as terminal Express middlewares)
 * - packages/shared/src/types/api.ts (implements ApiFailure interface)
 */

import type { NextFunction, Request, Response } from 'express';
import { MulterError } from 'multer';
import { ZodError } from 'zod';
import { ApiError } from '../lib/errors';
import { logger } from '../lib/logger';
import { isProd } from '../config/env';

// 404 NOT FOUND HANDLER:
// Intercepts unmatched requests and returns standard 404 response.
export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json({
    success: false,
    error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.path} not found` },
  });
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const reqId = (req as Request & { reqId?: string }).reqId;
  if (err instanceof ApiError) {
    logger.warn(
      { reqId, method: req.method, path: req.path, status: err.statusCode, code: err.code },
      err.message,
    );
    res.status(err.statusCode).json({
      success: false,
      error: { code: err.code, message: err.message, details: err.details, requestId: reqId },
    });
    return;
  }

  if (err instanceof ZodError) {
    logger.warn({ method: req.method, path: req.path, issues: err.issues }, 'Validation failed');
    res.status(422).json({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Validation failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
    });
    return;
  }

  if (err instanceof MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    logger.warn({ method: req.method, path: req.path, code: err.code }, err.message);
    res.status(status).json({
      success: false,
      error: { code: `UPLOAD_${err.code}`, message: err.message },
    });
    return;
  }

  const errName = (err as { name?: string })?.name ?? '';
  if (
    errName === 'MongoServerSelectionError' ||
    errName === 'MongoNetworkError' ||
    errName === 'MongoNotConnectedError' ||
    errName === 'MongooseServerSelectionError'
  ) {
    logger.error({ method: req.method, path: req.path, errName }, 'MongoDB storage unavailable');
    res.status(503).json({
      success: false,
      error: {
        code: 'STORAGE_UNAVAILABLE',
        message: 'Database storage is temporarily unavailable',
      },
    });
    return;
  }

  logger.error({ err, reqId, method: req.method, path: req.path }, 'Unhandled error');
  res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: isProd ? 'Something went wrong' : (err as Error)?.message ?? 'Unknown error',
      requestId: reqId,
    },
  });
}
