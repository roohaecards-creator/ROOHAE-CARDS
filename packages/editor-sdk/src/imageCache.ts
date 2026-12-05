/**
 * FILE PURPOSE:
 * Pre-decoded HTMLImageElement loader & bounded LRU cache for Fabric images.
 *
 * MAIN RESPONSIBILITY:
 * Deduplicates concurrent image requests, ensures browser image decoding runs
 * asynchronously before adding images onto the canvas, and reuses decoded bitmaps
 * across page switches and replacements without blocking active dragging.
 *
 * CONNECTED SYSTEMS:
 * - packages/editor-sdk/src/ObjectFactory.ts
 * - packages/editor-sdk/src/RoohaeEditor.ts
 */

const MAX_CACHE_ENTRIES = 60;
const inflight = new Map<string, Promise<HTMLImageElement>>();
const decodedCache = new Map<string, HTMLImageElement>();
const objectUrls = new Map<string, string>();

export type ImageBlobFetcher = (url: string) => Promise<Blob>;

function touchEntry(url: string, img: HTMLImageElement): void {
  if (decodedCache.has(url)) {
    decodedCache.delete(url);
  } else if (decodedCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = decodedCache.keys().next().value;
    if (oldestKey !== undefined) {
      decodedCache.delete(oldestKey);
      const oldObjUrl = objectUrls.get(oldestKey);
      if (oldObjUrl) {
        URL.revokeObjectURL(oldObjUrl);
        objectUrls.delete(oldestKey);
      }
    }
  }
  decodedCache.set(url, img);
}

function decodeHtmlImage(
  src: string,
  crossOrigin: string | null,
  displayErrorUrl: string,
): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    if (crossOrigin !== null && !src.startsWith('data:') && !src.startsWith('blob:')) {
      img.crossOrigin = crossOrigin;
    }
    img.decoding = 'async';

    img.onload = () => {
      const done = () => {
        if (img.naturalWidth === 0 || img.naturalHeight === 0) {
          reject(new Error(`Decoded image has zero dimensions: ${displayErrorUrl}`));
          return;
        }
        resolve(img);
      };
      if (typeof img.decode === 'function') {
        img.decode().then(done).catch(done);
      } else {
        done();
      }
    };

    img.onerror = () => {
      reject(new Error(`Failed to decode image asset: ${displayErrorUrl}`));
    };

    img.src = src;
  });
}

/**
 * Load and decode an image off the drag hot-path before constructing a FabricImage.
 * When `fetchImageBlob` is provided for remote URLs, fetches binary via authenticated API
 * (`Bearer` + refresh -> Blob -> ObjectURL) so private GridFS assets load without URL tokens
 * or CORS canvas tainting.
 */
export async function loadDecodedImage(
  url: string,
  crossOrigin: string | null = 'anonymous',
  fetchImageBlob?: ImageBlobFetcher,
): Promise<HTMLImageElement> {
  const cached = decodedCache.get(url);
  if (cached && cached.complete && cached.naturalWidth > 0) {
    touchEntry(url, cached);
    return cached;
  }

  const pending = inflight.get(url);
  if (pending) return pending;

  const promise = (async () => {
    const isDirect = url.startsWith('data:') || url.startsWith('blob:');
    if (fetchImageBlob && !isDirect) {
      const blob = await fetchImageBlob(url);
      const objUrl = URL.createObjectURL(blob);
      try {
        const img = await decodeHtmlImage(objUrl, null, url);
        objectUrls.set(url, objUrl);
        touchEntry(url, img);
        return img;
      } catch (err) {
        URL.revokeObjectURL(objUrl);
        throw err;
      }
    }

    const img = await decodeHtmlImage(url, crossOrigin, url);
    touchEntry(url, img);
    return img;
  })();

  inflight.set(url, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(url);
  }
}

/**
 * Pre-fetch and decode all image `src` references inside a Fabric page JSON object
 * via `loadDecodedImage` so `canvas.loadFromJSON` receives authenticated same-origin
 * `blob:` URLs instead of firing unauthenticated raw `<img>` requests.
 */
export async function preloadFabricJSONImages(
  json: Record<string, unknown>,
  fetchImageBlob?: ImageBlobFetcher,
): Promise<Record<string, unknown>> {
  const objects = Array.isArray(json.objects) ? (json.objects as Array<Record<string, unknown>>) : [];
  if (!objects.length) return json;

  const nextObjects = await Promise.all(
    objects.map(async (obj) => {
      const src = typeof obj.src === 'string' ? obj.src : '';
      if (!src) return obj;
      const decoded = await loadDecodedImage(src, 'anonymous', fetchImageBlob);
      const copy: Record<string, unknown> = { ...obj, src: decoded.src };
      if (copy.src && String(copy.src).startsWith('blob:')) {
        delete copy.crossOrigin;
      }
      return copy;
    }),
  );

  return { ...json, objects: nextObjects };
}
