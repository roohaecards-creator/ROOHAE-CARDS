/**
 * FILE PURPOSE:
 * Multi-page Preview and Front/Back card pairing resolution.
 *
 * MAIN RESPONSIBILITY:
 * Resolves the active editor page and its paired Front/Back counterpart using
 * stable page IDs without mutating the DesignDocument or defaulting to Page 1.
 */

import type { DesignPage } from '@roohae/shared';

export type PreviewSide = 'front' | 'back';

export interface PreviewPairState {
  /** Page ID that was active in the Editor when Preview opened. */
  selectedPageId: string;
  /** Same as selectedPageId — the starting face shown when Preview opens. */
  initialPageId: string;
  /** Page ID currently visible in the Preview modal. */
  currentPreviewPageId: string;
  /** Side ('front' | 'back') of the currently visible Preview page. */
  currentSide: PreviewSide;
  /** Side of the initial page when Preview opened. */
  initialSide: PreviewSide;
  /** Paired opposite-side page ID, or null if no counterpart exists. */
  pairedPageId: string | null;
  /** Side of the paired counterpart page, or null if none exists. */
  pairedSide: PreviewSide | null;
  /** 1-based card pair index (Page 1, Page 2, Page 3, Page 4...). */
  cardNumber: number;
  /** Whether the 3D card is currently flipped to its counterpart. */
  isFlipped: boolean;
  /** True only when a valid opposite-side counterpart page exists. */
  canFlip: boolean;
}

export function getPageSideAtIndex(index: number): PreviewSide {
  return index % 2 === 1 ? 'back' : 'front';
}

/**
 * Resolve the Preview state for a given DesignPage list and activePageId.
 * Pages are paired in twos: [0,1] -> Page 1, [2,3] -> Page 2, [4,5] -> Page 3, etc.
 */
export function resolvePreviewPair(
  pages: readonly DesignPage[],
  activePageId?: string | null,
): PreviewPairState | null {
  if (!pages.length) return null;

  let activeIndex = activePageId ? pages.findIndex((p) => p.id === activePageId) : 0;
  if (activeIndex < 0) activeIndex = 0;

  const activePage = pages[activeIndex]!;
  const isBack = activeIndex % 2 === 1;
  const cardNumber = Math.floor(activeIndex / 2) + 1;
  const initialSide: PreviewSide = isBack ? 'back' : 'front';
  const counterpartIndex = isBack ? activeIndex - 1 : activeIndex + 1;
  const pairedPage = pages[counterpartIndex] ?? null;
  const pairedSide: PreviewSide | null = pairedPage ? (isBack ? 'front' : 'back') : null;

  return {
    selectedPageId: activePage.id,
    initialPageId: activePage.id,
    currentPreviewPageId: activePage.id,
    currentSide: initialSide,
    initialSide,
    pairedPageId: pairedPage?.id ?? null,
    pairedSide,
    cardNumber,
    isFlipped: false,
    canFlip: Boolean(pairedPage),
  };
}

/**
 * Pure state transition for Flip Card. Does not mutate the editor's active page.
 */
export function togglePreviewFlip(state: PreviewPairState): PreviewPairState {
  if (!state.canFlip || !state.pairedPageId || !state.pairedSide) {
    return state;
  }
  const nextFlipped = !state.isFlipped;
  return {
    ...state,
    isFlipped: nextFlipped,
    currentPreviewPageId: nextFlipped ? state.pairedPageId : state.initialPageId,
    currentSide: nextFlipped ? state.pairedSide : state.initialSide,
  };
}
