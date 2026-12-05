/**
 * FILE PURPOSE:
 * Binary magic-byte inspection and SVG content sanitization helpers.
 *
 * MAIN RESPONSIBILITY:
 * Validates uploaded image and font headers against actual file signatures to block spoofed MIME types,
 * and sanitizes SVG payloads to remove active scripting vectors before storage.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/middlewares/upload.middleware.ts (validates stream header magic bytes)
 * - apps/api/src/modules/assets/assets.service.ts (sanitizes SVGs before GridFS persistence)
 */

import { ApiError } from './errors';

/** Inspect the first bytes of a file buffer to verify it matches the declared image MIME type. */
export function isValidImageMagic(head: Buffer, mimeType: string): boolean {
  if (head.length < 4) return false;

  switch (mimeType) {
    case 'image/png':
      return (
        head.length >= 8 &&
        head[0] === 0x89 &&
        head[1] === 0x50 &&
        head[2] === 0x4e &&
        head[3] === 0x47 &&
        head[4] === 0x0d &&
        head[5] === 0x0a &&
        head[6] === 0x1a &&
        head[7] === 0x0a
      );

    case 'image/jpeg':
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;

    case 'image/gif': {
      const sig = head.subarray(0, 6).toString('ascii');
      return sig === 'GIF87a' || sig === 'GIF89a';
    }

    case 'image/webp':
      return (
        head.length >= 12 &&
        head.subarray(0, 4).toString('ascii') === 'RIFF' &&
        head.subarray(8, 12).toString('ascii') === 'WEBP'
      );

    case 'image/svg+xml': {
      const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
      return text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'));
    }

    default:
      return false;
  }
}

/** Inspect the first 4 bytes of a font file to verify OTF, TTF, WOFF, or WOFF2 signature. */
export function isValidFontMagic(head: Buffer, ext: string): boolean {
  if (head.length < 4) return false;
  const tag = head.subarray(0, 4).toString('ascii');
  switch (ext.toLowerCase()) {
    case '.woff':
      return tag === 'wOFF';
    case '.woff2':
      return tag === 'wOF2';
    case '.otf':
      return tag === 'OTTO';
    case '.ttf':
      return (
        (head[0] === 0x00 && head[1] === 0x01 && head[2] === 0x00 && head[3] === 0x00) ||
        tag === 'true' ||
        tag === 'typ1'
      );
    default:
      return false;
  }
}

/**
 * Strip unsafe elements and scripting attributes from SVG text while keeping
 * valid vector graphics intact. Rejects payloads that do not contain an <svg> root.
 */
export function sanitizeSvg(rawSvg: string): string {
  const trimmed = rawSvg.replace(/^\uFEFF/, '').trim();
  if (!/<svg[\s>]/i.test(trimmed)) {
    throw ApiError.badRequest('Invalid SVG content');
  }

  let cleaned = trimmed;
  // Remove active content containers
  cleaned = cleaned.replace(
    /<(script|foreignObject|iframe|object|embed|applet)\b[^>]*>[\s\S]*?<\/\1>/gi,
    '',
  );
  cleaned = cleaned.replace(/<(script|foreignObject|iframe|object|embed|applet)\b[^>]*\/?>/gi, '');

  // Strip inline event handlers (onload=, onclick=, onerror=, etc.)
  cleaned = cleaned.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Neutralize javascript:/vbscript:/data:text/html URIs in href/xlink:href/src
  cleaned = cleaned.replace(
    /\s(?:xlink:)?(?:href|src)\s*=\s*(?:"\s*(?:javascript|vbscript|data:text\/html)[^"]*"|'\s*(?:javascript|vbscript|data:text\/html)[^']*')/gi,
    '',
  );

  // Neutralize CSS expressions or javascript: inside style attributes
  cleaned = cleaned.replace(
    /style\s*=\s*"([^"]*)"/gi,
    (_m, css: string) =>
      `style="${css.replace(/expression\s*\([^)]*\)|javascript\s*:|vbscript\s*:/gi, '')}"`,
  );
  cleaned = cleaned.replace(
    /style\s*=\s*'([^']*)'/gi,
    (_m, css: string) =>
      `style='${css.replace(/expression\s*\([^)]*\)|javascript\s*:|vbscript\s*:/gi, '')}'`,
  );

  return cleaned;
}
