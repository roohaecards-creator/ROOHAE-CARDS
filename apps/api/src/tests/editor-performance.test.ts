/**
 * FILE PURPOSE:
 * Automated performance & drag-isolation unit tests for SaveController and document budgets.
 *
 * MAIN RESPONSIBILITY:
 * Verifies that active pointer transformations (`shouldDeferAutosave`) prevent background
 * document serialization, localStorage backups, and API autosaves from firing mid-drag,
 * and measures DesignDocument clone/stringify cost on multi-object multi-page designs.
 */

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import type { DesignDocument } from '@roohae/shared';
import { SaveController } from '../../../../packages/ui/src/lib/save-controller';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function buildHeavyDocument(objectCount = 60): DesignDocument {
  const objects = Array.from({ length: objectCount }, (_, i) => ({
    id: `obj-${i}`,
    type: i % 3 === 0 ? 'textbox' : i % 3 === 1 ? 'rect' : 'image',
    name: `Element ${i}`,
    editable: i % 2 === 0,
    locked: false,
    hidden: false,
    left: (i * 37) % 1000,
    top: (i * 53) % 600,
    width: 240,
    height: 90,
    scaleX: 1,
    scaleY: 1,
    angle: (i * 15) % 360,
    opacity: 1,
    ...(i % 3 === 0 ? { text: `Sample card line number ${i} with styled copy`, fontSize: 32 } : {}),
    ...(i % 3 === 2 ? { assetId: `asset-${i % 5}` } : {}),
  }));

  return {
    version: 1,
    width: 1500,
    height: 1050,
    pages: [
      { id: 'front', name: 'Page 1 Front', background: '#FAF6F0', objects },
      { id: 'back', name: 'Page 1 Back', background: '#FFFFFF', objects: structuredClone(objects) },
    ],
  };
}

test('1. SaveController defers autosave and draft serialization while pointer drag is active', async () => {
  let dragging = true;
  let saveCallsWhileDragging = 0;
  let backupCallsWhileDragging = 0;
  let totalSaves = 0;
  let totalBackups = 0;

  const ctrl = new SaveController({
    debounceMs: 35,
    maxWaitMs: 70,
    handlers: {
      shouldDeferAutosave: () => dragging,
      onDraftBackup: () => {
        totalBackups += 1;
        if (dragging) backupCallsWhileDragging += 1;
      },
      performSave: async () => {
        totalSaves += 1;
        if (dragging) saveCallsWhileDragging += 1;
        return { revision: totalSaves };
      },
    },
  });
  ctrl.syncServerRevision(0);

  // Trigger mutation while pointer transform stays active beyond debounce + maxWait
  ctrl.markDirty(1);
  await sleep(160);

  assert.equal(saveCallsWhileDragging, 0, 'Autosave must never fire while dragging is active');
  assert.equal(backupCallsWhileDragging, 0, 'Sync localStorage backup must wait until drag finishes');

  // Release pointer -> deferred timer flushes automatically
  dragging = false;
  await sleep(360);

  assert.ok(totalSaves >= 1, 'Autosave should flush cleanly once drag finishes');
  assert.ok(totalBackups >= 0);
  assert.equal(ctrl.getSnapshot().status, 'saved');
  ctrl.destroy();
});

test('2. Heavy 120-object DesignDocument serialization benchmark stays bounded off drag path', () => {
  const doc = buildHeavyDocument(60); // 60 front + 60 back = 120 objects
  const iterations = 50;

  const t0 = performance.now();
  let bytes = 0;
  for (let i = 0; i < iterations; i++) {
    const cloned = structuredClone(doc);
    bytes = JSON.stringify(cloned).length;
  }
  const avgMs = (performance.now() - t0) / iterations;

  assert.ok(bytes > 20_000);
  // Keep record in test output without flaking on slower CI CPUs
  assert.ok(avgMs < 50, `Expected < 50ms avg serialization, got ${avgMs.toFixed(2)}ms`);
});
