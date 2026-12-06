import { createHash } from 'node:crypto';
import type { DesignDocument } from '@roohae/shared';

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) {
        sorted[key] = sortKeysDeep(child);
      }
    }
    return sorted;
  }
  return value;
}

/** Deterministic SHA-256 hash of a DesignDocument independent of object key ordering. */
export function hashDesignDocument(doc: DesignDocument | Record<string, unknown>): string {
  const canonical = JSON.stringify(sortKeysDeep(doc));
  return createHash('sha256').update(canonical).digest('hex');
}
