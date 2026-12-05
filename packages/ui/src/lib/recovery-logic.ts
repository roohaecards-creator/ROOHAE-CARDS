/**
 * FILE PURPOSE:
 * Framework-free local recovery draft evaluation and types.
 *
 * MAIN RESPONSIBILITY:
 * Defines the recovery draft payload shape (id, type, revisions, timestamps,
 * serialized document, and asset references) and compares local drafts against
 * server revisions/timestamps so an older draft never overwrites a newer server version.
 */

import type { DesignDocument } from '@roohae/shared';

export type RecoveryDocumentType = 'template' | 'project' | 'draft';

export interface EditorRecoveryDraft {
  documentId?: string;
  documentType?: RecoveryDocumentType;
  title: string;
  document: DesignDocument;
  assetIds?: string[];
  localRevision?: number;
  savedAt: number;
  /** Server revision this draft branched from, used to avoid silently overwriting newer server data. */
  baseRevision?: number;
}

export type RecoveryDecision = 'none' | 'restore' | 'conflict';

export function evaluateRecoveryDraft(
  draft: EditorRecoveryDraft | null,
  serverUpdatedAt: string | undefined,
  serverRevision: number | undefined,
): RecoveryDecision {
  if (!draft) return 'none';
  if (
    typeof draft.baseRevision === 'number' &&
    typeof serverRevision === 'number' &&
    serverRevision > draft.baseRevision
  ) {
    return 'conflict';
  }
  const serverMs = serverUpdatedAt ? Date.parse(serverUpdatedAt) : 0;
  if (draft.savedAt > serverMs + 2000) {
    return 'restore';
  }
  return 'none';
}
