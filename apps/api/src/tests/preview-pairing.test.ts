/**
 * FILE PURPOSE:
 * Automated tests for multi-page Preview selection, Front/Back card pairing,
 * Preview state isolation, document switching, and read-only data integrity (Tests A–G).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DesignDocument, DesignPage } from '@roohae/shared';
import {
  resolvePreviewPair,
  togglePreviewFlip,
} from '../../../../packages/editor-sdk/src/previewPairing';

function makeMultiCardDoc(cardCount = 4): DesignDocument {
  const pages: DesignPage[] = [];
  for (let c = 1; c <= cardCount; c++) {
    pages.push(
      {
        id: `p${c}-front`,
        name: `Page ${c} Front`,
        background: '#ffffff',
        objects: [
          {
            id: `obj-${c}-f`,
            type: 'textbox',
            name: `Card ${c} Front Title`,
            left: 20,
            top: 20,
            width: 200,
            height: 40,
            text: `Page ${c} Front`,
            editable: true,
            locked: false,
            hidden: false,
          },
        ],
      },
      {
        id: `p${c}-back`,
        name: `Page ${c} Back`,
        background: '#f8f4ef',
        objects: [
          {
            id: `obj-${c}-b`,
            type: 'textbox',
            name: `Card ${c} Back Title`,
            left: 20,
            top: 20,
            width: 200,
            height: 40,
            text: `Page ${c} Back`,
            editable: true,
            locked: false,
            hidden: false,
          },
        ],
      },
    );
  }
  return { version: 1, width: 600, height: 400, pages };
}

test('Test A–D: Pages 1, 2, 3, and 4 open on the selected page and flip to their paired Front/Back side', () => {
  const doc = makeMultiCardDoc(4);

  for (const cardNum of [1, 2, 3, 4]) {
    const frontId = `p${cardNum}-front`;
    const backId = `p${cardNum}-back`;

    let state = resolvePreviewPair(doc.pages, frontId)!;
    assert.ok(state);
    assert.equal(state.cardNumber, cardNum);
    assert.equal(state.initialPageId, frontId);
    assert.equal(state.currentPreviewPageId, frontId);
    assert.equal(state.currentSide, 'front');
    assert.equal(state.pairedPageId, backId);
    assert.equal(state.canFlip, true);
    assert.equal(state.isFlipped, false);

    state = togglePreviewFlip(state);
    assert.equal(state.currentPreviewPageId, backId);
    assert.equal(state.currentSide, 'back');
    assert.equal(state.isFlipped, true);
    // Editor's selectedPageId remains unchanged
    assert.equal(state.selectedPageId, frontId);

    state = togglePreviewFlip(state);
    assert.equal(state.currentPreviewPageId, frontId);
    assert.equal(state.currentSide, 'front');
    assert.equal(state.isFlipped, false);
  }
});

test('Test E: Preview state isolation — closing after Flip preserves active page and reopens fresh', () => {
  const doc = makeMultiCardDoc(4);
  const editorActivePageId = 'p3-front';

  // Open on Page 3 and flip to Back
  const firstOpen = togglePreviewFlip(resolvePreviewPair(doc.pages, editorActivePageId)!);
  assert.equal(firstOpen.currentPreviewPageId, 'p3-back');
  assert.equal(firstOpen.selectedPageId, 'p3-front');

  // Reopen Preview while Editor still has Page 3 selected -> starts fresh at Page 3 Front
  const reopened = resolvePreviewPair(doc.pages, editorActivePageId)!;
  assert.equal(reopened.currentPreviewPageId, 'p3-front');
  assert.equal(reopened.isFlipped, false);
  assert.equal(reopened.cardNumber, 3);
});

test('Test F: Switching documents resets Preview state with no stale page IDs', () => {
  const docA = makeMultiCardDoc(4);
  const docB: DesignDocument = {
    version: 1,
    width: 600,
    height: 400,
    pages: [
      { id: 'docB-only-front', name: 'Page 1 Front', background: '#ffffff', objects: [] },
    ],
  };

  const stateA = togglePreviewFlip(resolvePreviewPair(docA.pages, 'p4-front')!);
  assert.equal(stateA.currentPreviewPageId, 'p4-back');

  // Open docB (single-sided) -> must not retain p4-front / p4-back and must disable Flip
  const stateB = resolvePreviewPair(docB.pages, 'docB-only-front')!;
  assert.equal(stateB.currentPreviewPageId, 'docB-only-front');
  assert.equal(stateB.pairedPageId, null);
  assert.equal(stateB.canFlip, false);
  assert.equal(togglePreviewFlip(stateB).currentPreviewPageId, 'docB-only-front');
});

test('Test G: Preview pairing and flipping never mutate the DesignDocument', () => {
  const doc = makeMultiCardDoc(4);
  const before = JSON.stringify(doc);

  for (const page of doc.pages) {
    const s1 = resolvePreviewPair(doc.pages, page.id)!;
    const s2 = togglePreviewFlip(s1);
    togglePreviewFlip(s2);
  }

  assert.equal(JSON.stringify(doc), before);
});
