/**
 * FILE PURPOSE:
 * Storage driver factory and singleton provider accessor.
 *
 * MAIN RESPONSIBILITY:
 * Returns the MongoGridFSStorageProvider singleton backed by MongoDB Atlas GridFS
 * (roohaeImages.files / roohaeImages.chunks). No local filesystem or external object
 * storage fallback is used.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/assets/assets.service.ts (uploads and streams media files)
 * - apps/api/src/modules/fonts/fonts.service.ts (uploads and streams font files)
 * - apps/api/src/config/database.ts (ensures GridFS indexes after DB connect)
 */

import { MongoGridFSStorageProvider } from './gridfs.storage';
import type { StorageProvider } from './storage.provider';

let instance: MongoGridFSStorageProvider | undefined;

export function getStorage(): MongoGridFSStorageProvider {
  if (!instance) {
    instance = new MongoGridFSStorageProvider();
  }
  return instance;
}

export async function ensureStorageReady(): Promise<void> {
  await getStorage().ensureIndexes();
}

export type { StorageProvider } from './storage.provider';
