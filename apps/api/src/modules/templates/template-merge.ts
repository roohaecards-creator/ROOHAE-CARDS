/**
 * FILE PURPOSE:
 * Deterministic three-way merge between an original published TemplateVersion (base),
 * a newer published TemplateVersion (latest), and a customized user Project document (user).
 *
 * MAIN RESPONSIBILITY:
 * Propagates non-conflicting template updates (removed/added/updated objects, backgrounds, pages)
 * while strictly preserving any fields or objects that the user has independently customized.
 *
 * CONNECTED SYSTEMS:
 * - apps/api/src/modules/projects/projects.service.ts (merge preview & apply)
 */

import type { DesignDocument, DesignObject, DesignPage } from '@roohae/shared';

export interface MergeSummary {
  addedObjects: number;
  removedObjects: number;
  updatedObjects: number;
  preservedCustomizations: number;
  addedPages: number;
  removedPages: number;
}

export interface ThreeWayMergeResult {
  document: DesignDocument;
  summary: MergeSummary;
  changed: boolean;
}

function stableDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!stableDeepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!stableDeepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

function mergeObject(
  baseObj: DesignObject,
  latestObj: DesignObject,
  userObj: DesignObject,
  summary: MergeSummary,
): DesignObject {
  const merged = structuredClone(userObj) as Record<string, unknown>;
  const baseRec = baseObj as Record<string, unknown>;
  const latestRec = latestObj as Record<string, unknown>;
  const userRec = userObj as Record<string, unknown>;

  const allKeys = new Set([
    ...Object.keys(baseRec),
    ...Object.keys(latestRec),
    ...Object.keys(userRec),
  ]);

  let updatedAnyField = false;
  let preservedAnyField = false;

  for (const key of allKeys) {
    if (key === 'id') continue;
    const baseVal = baseRec[key];
    const latestVal = latestRec[key];
    const userVal = userRec[key];

    const adminChanged = !stableDeepEqual(baseVal, latestVal);
    if (!adminChanged) continue;

    const userChanged = !stableDeepEqual(baseVal, userVal);
    if (!userChanged) {
      if (latestVal === undefined) {
        delete merged[key];
      } else {
        merged[key] = structuredClone(latestVal);
      }
      updatedAnyField = true;
    } else {
      preservedAnyField = true;
    }
  }

  if (updatedAnyField) summary.updatedObjects += 1;
  if (preservedAnyField) summary.preservedCustomizations += 1;

  return merged as unknown as DesignObject;
}

function mergePage(
  basePage: DesignPage,
  latestPage: DesignPage,
  userPage: DesignPage,
  summary: MergeSummary,
): DesignPage {
  const mergedPage = structuredClone(userPage);

  // Merge page background if user has not customized it.
  if (
    !stableDeepEqual(basePage.background, latestPage.background) &&
    stableDeepEqual(basePage.background, userPage.background)
  ) {
    mergedPage.background = structuredClone(latestPage.background);
  }

  // Merge page name if unchanged by user.
  if (basePage.name !== latestPage.name && basePage.name === userPage.name) {
    mergedPage.name = latestPage.name;
  }

  const baseById = new Map(basePage.objects.map((o) => [o.id, o]));
  const latestById = new Map(latestPage.objects.map((o) => [o.id, o]));
  const userById = new Map(userPage.objects.map((o) => [o.id, o]));

  const nextObjects: DesignObject[] = [];
  const handledIds = new Set<string>();

  // Walk user objects in order to preserve user's layer ordering where possible.
  for (const userObj of userPage.objects) {
    handledIds.add(userObj.id);
    const baseObj = baseById.get(userObj.id);
    const latestObj = latestById.get(userObj.id);

    if (!baseObj) {
      // Added by user (or already present without base): keep user object.
      nextObjects.push(structuredClone(userObj));
      continue;
    }

    if (!latestObj) {
      // Admin removed this object in the new template version.
      if (stableDeepEqual(baseObj, userObj)) {
        // User never customized it -> safe to remove.
        summary.removedObjects += 1;
      } else {
        // User modified/replaced/repositioned it -> preserve user's work.
        nextObjects.push(structuredClone(userObj));
        summary.preservedCustomizations += 1;
      }
      continue;
    }

    // Exists in base, latest, and user -> field-level 3-way merge.
    nextObjects.push(mergeObject(baseObj, latestObj, userObj, summary));
  }

  // Append objects newly added by Admin in latestPage.
  for (const latestObj of latestPage.objects) {
    if (handledIds.has(latestObj.id) || baseById.has(latestObj.id) || userById.has(latestObj.id)) {
      continue;
    }
    nextObjects.push(structuredClone(latestObj));
    summary.addedObjects += 1;
  }

  mergedPage.objects = nextObjects;
  return mergedPage;
}

export function threeWayMergeDesignDocument(
  baseDoc: DesignDocument,
  latestDoc: DesignDocument,
  userDoc: DesignDocument,
): ThreeWayMergeResult {
  const summary: MergeSummary = {
    addedObjects: 0,
    removedObjects: 0,
    updatedObjects: 0,
    preservedCustomizations: 0,
    addedPages: 0,
    removedPages: 0,
  };

  const mergedDoc = structuredClone(userDoc);
  const basePagesById = new Map(baseDoc.pages.map((p) => [p.id, p]));
  const latestPagesById = new Map(latestDoc.pages.map((p) => [p.id, p]));
  const userPagesById = new Map(userDoc.pages.map((p) => [p.id, p]));

  const nextPages: DesignPage[] = [];
  const handledPageIds = new Set<string>();

  for (const userPage of userDoc.pages) {
    handledPageIds.add(userPage.id);
    const basePage = basePagesById.get(userPage.id);
    const latestPage = latestPagesById.get(userPage.id);

    if (!basePage) {
      nextPages.push(structuredClone(userPage));
      continue;
    }

    if (!latestPage) {
      if (stableDeepEqual(basePage, userPage)) {
        summary.removedPages += 1;
      } else {
        nextPages.push(structuredClone(userPage));
        summary.preservedCustomizations += 1;
      }
      continue;
    }

    nextPages.push(mergePage(basePage, latestPage, userPage, summary));
  }

  for (const latestPage of latestDoc.pages) {
    if (
      handledPageIds.has(latestPage.id) ||
      basePagesById.has(latestPage.id) ||
      userPagesById.has(latestPage.id)
    ) {
      continue;
    }
    nextPages.push(structuredClone(latestPage));
    summary.addedPages += 1;
  }

  mergedDoc.pages = nextPages;
  const changed = !stableDeepEqual(userDoc, mergedDoc);
  return { document: mergedDoc, summary, changed };
}
