/**
 * FILE PURPOSE:
 * Pure, DOM-free classification helper identifying user-created drawing strokes.
 *
 * MAIN RESPONSIBILITY:
 * Determines whether a canvas/design object is an erasable user-created drawing stroke
 * (`roohAssetType === 'draw'` or `roohDrawStyle` without an `assetId` / `placeholderName` / `locked`).
 */

export function isErasableDrawingObject(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  const o = obj as Record<string, unknown>;
  if (o._roohTransient || o.locked || o.placeholderName) return false;

  const isTaggedDraw = o.roohAssetType === 'draw' || Boolean(o.roohDrawStyle);
  if (!isTaggedDraw) return false;

  // Never treat an asset-backed image (uploaded/template/background photo) as a drawing stroke.
  if (o.type === 'image' && o.assetId) {
    return false;
  }

  return true;
}
