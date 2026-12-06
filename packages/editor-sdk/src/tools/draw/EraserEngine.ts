/**
 * FILE PURPOSE:
 * Drawing-only eraser engine for Roohae Editor.
 *
 * MAIN RESPONSIBILITY:
 * Erases ONLY user-created freehand drawing strokes (BaseDrawEngine Paths and BrushEngine strokes
 * explicitly tagged with `roohAssetType === 'draw'` or `roohDrawStyle`).
 * Strictly ignores and protects all uploaded/template/background images, placeholders, text,
 * shapes, non-drawing vector paths, backgrounds, and locked elements.
 *
 * CONNECTED SYSTEMS:
 * - packages/editor-sdk/src/tools/common/ToolManager.ts (manages eraser lifecycle)
 * - packages/editor-sdk/src/tools/draw/BaseDrawEngine.ts (tags Path strokes with roohAssetType='draw')
 * - packages/editor-sdk/src/tools/draw/BrushEngine.ts (tags brush strokes with roohAssetType='draw')
 * - packages/editor-sdk/src/RoohaeEditor.ts (commit & undo/redo history)
 */

import { Path, Point, Image as FabricImage, util } from 'fabric';
import { BaseDrawTool } from './BaseDrawTool';
import { ToolContext } from '../common/BaseTool';
import { newObjectId } from '../../serialization';
import { isErasableDrawingObject } from './drawing-classifier';
import { distance, smoothPathFromPoints } from './utils';

export { isErasableDrawingObject };

function resamplePoints(points: Point[], maxDist = 4): Point[] {
  if (points.length < 2) return points;
  const dense: Point[] = [points[0]!];
  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const d = distance(p1, p2);
    if (d > maxDist) {
      const steps = Math.ceil(d / maxDist);
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        dense.push(new Point(p1.x + t * (p2.x - p1.x), p1.y + t * (p2.y - p1.y)));
      }
    } else {
      dense.push(p2);
    }
  }
  return dense;
}

export class EraserEngine extends BaseDrawTool {
  private isDrawing = false;
  private didModify = false;
  private eraserCircle: Path | null = null;
  private radius = 20;
  private lastPointer: Point | null = null;
  private erasedBrushStrokes = new Map<FabricImage, HTMLCanvasElement>();

  constructor(context: ToolContext) {
    super('draw-eraser', context);
    this.config.thickness = 20;
  }

  protected override pointerDown(e: any): void {
    this.canvas.discardActiveObject();
    const pointer = e.scenePoint || this.canvas.getScenePoint(e.e);
    this.isDrawing = true;
    this.didModify = false;
    this.lastPointer = pointer;
    this.erasedBrushStrokes.clear();
    this.radius = Math.max(5, this.config.thickness);

    this.updateEraserCursor(pointer);
    this.eraseAlongSegment(pointer, pointer);
  }

  protected override pointerMove(e: any): void {
    const pointer = e.scenePoint || this.canvas.getScenePoint(e.e);
    this.radius = Math.max(5, this.config.thickness);

    this.updateEraserCursor(pointer);

    if (!this.isDrawing) return;
    const from = this.lastPointer ?? pointer;
    this.eraseAlongSegment(from, pointer);
    this.lastPointer = pointer;
  }

  protected override pointerUp(_e: any): void {
    if (this.isDrawing) {
      this.isDrawing = false;
      this.lastPointer = null;
      const modifiedBrushStrokes = Array.from(this.erasedBrushStrokes.entries());
      this.erasedBrushStrokes.clear();

      for (const [strokeImg, canvasEl] of modifiedBrushStrokes) {
        if (this.isCanvasFullyTransparent(canvasEl)) {
          this.canvas.remove(strokeImg);
        } else {
          (strokeImg as unknown as { src?: string }).src = canvasEl.toDataURL('image/png');
          strokeImg.set({ objectCaching: true, dirty: true });
        }
      }

      if (this.didModify || modifiedBrushStrokes.length > 0) {
        this.canvas.requestRenderAll();
        this.editor.commit();
      }
      this.didModify = false;
    }
    this.removeEraserCursor();
  }

  protected override onDeactivate(): void {
    this.isDrawing = false;
    this.didModify = false;
    this.lastPointer = null;
    this.erasedBrushStrokes.clear();
    this.removeEraserCursor();
  }

  protected override onConfigChange(): void {
    this.radius = Math.max(5, this.config.thickness);
  }

  private isCanvasFullyTransparent(canvasEl: HTMLCanvasElement): boolean {
    try {
      const ctx = canvasEl.getContext('2d');
      if (!ctx) return false;
      const { data } = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
      for (let i = 3; i < data.length; i += 4) {
        if ((data[i] ?? 0) > 0) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private updateEraserCursor(pointer: Point): void {
    if (!this.eraserCircle) {
      this.eraserCircle = new Path(this.createCirclePath(pointer.x, pointer.y, this.radius), {
        fill: 'rgba(239, 68, 68, 0.15)',
        stroke: '#EF4444',
        strokeWidth: 1.5,
        selectable: false,
        evented: false,
        hasControls: false,
        hasBorders: false,
      });
      (this.eraserCircle as any)._roohTransient = true;
      this.canvas.add(this.eraserCircle);
    } else {
      this.eraserCircle.set({
        path: this.createCirclePath(pointer.x, pointer.y, this.radius) as any,
      });
    }
    this.canvas.requestRenderAll();
  }

  private removeEraserCursor(): void {
    if (this.eraserCircle) {
      this.canvas.remove(this.eraserCircle);
      this.eraserCircle = null;
      this.canvas.requestRenderAll();
    }
  }

  private eraseAlongSegment(from: Point, to: Point): void {
    const dist = distance(from, to);
    const step = Math.max(2, this.radius * 0.35);
    if (dist <= step) {
      this.eraseAtPoint(to, from);
      return;
    }
    const steps = Math.ceil(dist / step);
    let prev = from;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const pt = new Point(from.x + t * (to.x - from.x), from.y + t * (to.y - from.y));
      this.eraseAtPoint(pt, prev);
      prev = pt;
    }
  }

  private eraseAtPoint(pointer: Point, prevPointer?: Point): void {
    const objects = this.canvas.getObjects();
    const eraserRadius = this.radius;
    let needsRender = false;

    for (let i = objects.length - 1; i >= 0; i--) {
      const obj = objects[i] as any;
      if (obj === this.eraserCircle) continue;
      if (!isErasableDrawingObject(obj)) continue;

      const bbox = obj.getBoundingRect
        ? obj.getBoundingRect()
        : { left: obj.left, top: obj.top, width: obj.width, height: obj.height };

      const isNearBbox = !(
        pointer.x + eraserRadius < bbox.left ||
        pointer.x - eraserRadius > bbox.left + bbox.width ||
        pointer.y + eraserRadius < bbox.top ||
        pointer.y - eraserRadius > bbox.top + bbox.height
      );
      if (!isNearBbox) continue;

      if (obj instanceof Path) {
        const matrix = obj.calcTransformMatrix();
        const pathData = (obj.path as unknown as any[][]) || [];
        const pathOffsetX = obj.pathOffset ? obj.pathOffset.x : 0;
        const pathOffsetY = obj.pathOffset ? obj.pathOffset.y : 0;

        const rawPoints: Point[] = [];
        for (const cmd of pathData) {
          if (!cmd || cmd.length < 3) continue;
          const rawX = cmd[cmd.length - 2];
          const rawY = cmd[cmd.length - 1];
          if (typeof rawX !== 'number' || typeof rawY !== 'number') continue;
          const localPt = new Point(rawX - pathOffsetX, rawY - pathOffsetY);
          const transformed = localPt.transform(matrix);
          rawPoints.push(new Point(transformed.x, transformed.y));
        }

        if (rawPoints.length < 2) continue;

        const densePoints = resamplePoints(rawPoints, 4);
        const strokeWidthPad = (obj.strokeWidth || 4) / 2;
        const effectiveRadius = eraserRadius + strokeWidthPad;

        const isInside = densePoints.map((pt) => distance(pt, pointer) <= effectiveRadius);
        const insideCount = isInside.filter(Boolean).length;
        if (insideCount === 0) continue;

        this.didModify = true;
        if (insideCount === densePoints.length) {
          this.canvas.remove(obj);
          needsRender = true;
          continue;
        }

        const subRuns: Point[][] = [];
        let currentRun: Point[] = [];
        for (let k = 0; k < densePoints.length; k++) {
          const pt = densePoints[k]!;
          if (!isInside[k]) {
            currentRun.push(pt);
          } else if (currentRun.length > 0) {
            subRuns.push(currentRun);
            currentRun = [];
          }
        }
        if (currentRun.length > 0) subRuns.push(currentRun);

        this.canvas.remove(obj);
        needsRender = true;

        let reusedOriginalId = false;
        const origAny = obj as any;
        for (const run of subRuns) {
          if (run.length >= 2) {
            const newPathArray = smoothPathFromPoints(run);
            const assignedId = !reusedOriginalId && origAny.id ? origAny.id : newObjectId();
            reusedOriginalId = true;
            const newPath = new Path(newPathArray as any, {
              id: assignedId,
              name: origAny.name,
              fill: null,
              stroke: obj.stroke ?? '#000000',
              strokeWidth: obj.strokeWidth || 4,
              strokeLineCap: obj.strokeLineCap || 'round',
              strokeLineJoin: obj.strokeLineJoin || 'round',
              opacity: obj.opacity ?? 1,
              selectable: false,
              evented: false,
              hasControls: false,
              hasBorders: false,
              roohEditable: Boolean(origAny.roohEditable),
              locked: Boolean(origAny.locked),
              hidden: Boolean(origAny.hidden),
              roohAssetType: origAny.roohAssetType || 'draw',
              roohDrawStyle: origAny.roohDrawStyle || 'draw-pencil',
            } as any);
            this.canvas.add(newPath);
          }
        }
      } else if (
        (obj.type === 'image' || obj instanceof FabricImage) &&
        obj.roohDrawStyle === 'draw-brush' &&
        !obj.assetId
      ) {
        try {
          const inv = util.invertTransform(obj.calcTransformMatrix());
          const localCenterPt = pointer.transform(inv);
          const prevLocalCenterPt = (prevPointer ?? pointer).transform(inv);
          const imgWidth = obj.width || 1;
          const imgHeight = obj.height || 1;
          const localX = localCenterPt.x + imgWidth / 2;
          const localY = localCenterPt.y + imgHeight / 2;
          const prevLocalX = prevLocalCenterPt.x + imgWidth / 2;
          const prevLocalY = prevLocalCenterPt.y + imgHeight / 2;
          const scaleFactor = Math.max(
            0.01,
            Math.max(Math.abs(obj.scaleX || 1), Math.abs(obj.scaleY || 1)),
          );
          const localRadius = eraserRadius / scaleFactor;

          const element = typeof obj.getElement === 'function' ? obj.getElement() : obj._element;
          if (!element) continue;

          let canvasEl: HTMLCanvasElement;
          let ctx: CanvasRenderingContext2D;

          if (element instanceof HTMLCanvasElement) {
            canvasEl = element;
            ctx = canvasEl.getContext('2d')!;
          } else {
            canvasEl = document.createElement('canvas');
            canvasEl.width = element.naturalWidth || imgWidth || element.width || 300;
            canvasEl.height = element.naturalHeight || imgHeight || element.height || 300;
            ctx = canvasEl.getContext('2d')!;
            ctx.globalCompositeOperation = 'source-over';
            ctx.drawImage(element, 0, 0, canvasEl.width, canvasEl.height);
            if (typeof obj.setElement === 'function') {
              obj.setElement(canvasEl);
            } else {
              obj._element = canvasEl;
            }
          }

          const pxRatioX = canvasEl.width / imgWidth;
          const pxRatioY = canvasEl.height / imgHeight;
          const drawX = localX * pxRatioX;
          const drawY = localY * pxRatioY;
          const prevDrawX = prevLocalX * pxRatioX;
          const prevDrawY = prevLocalY * pxRatioY;
          const drawR = localRadius * Math.max(pxRatioX, pxRatioY);

          ctx.save();
          ctx.globalCompositeOperation = 'destination-out';
          if (Math.hypot(drawX - prevDrawX, drawY - prevDrawY) > 0.5) {
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            ctx.lineWidth = drawR * 2;
            ctx.beginPath();
            ctx.moveTo(prevDrawX, prevDrawY);
            ctx.lineTo(drawX, drawY);
            ctx.stroke();
          } else {
            ctx.beginPath();
            ctx.arc(drawX, drawY, drawR, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();

          obj.set({ objectCaching: false, dirty: true });
          obj.setCoords();
          this.erasedBrushStrokes.set(obj as FabricImage, canvasEl);
          this.didModify = true;
          needsRender = true;
        } catch (err) {
          console.warn('[EraserEngine] Skipping brush stroke erase pass:', err);
        }
      }
    }

    if (needsRender) {
      this.canvas.requestRenderAll();
    }
  }

  private createCirclePath(x: number, y: number, r: number): any[] {
    return [
      ['M', x, y - r],
      ['A', r, r, 0, 1, 1, x, y + r],
      ['A', r, r, 0, 1, 1, x, y - r],
    ];
  }
}
