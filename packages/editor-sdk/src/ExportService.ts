/**
 * FILE PURPOSE:
 * Roohae Export Service & Offscreen Print-Ready Rendering Engine.
 *
 * MAIN RESPONSIBILITY:
 * Offscreen rendering engine for production design exports.
 * Renders design documents at native resolution on an offscreen StaticCanvas,
 * resolving original high-resolution assets, applying background filters,
 * and generating print-ready deliverables:
 * 1. PNG: Lossless full-resolution raster export.
 * 2. JPG: High-quality compressed export.
 * 3. PDF: Multi-page print-ready vector/raster PDF generated via pdf-lib at 300 DPI physical points ((width / 300) * 72).
 * 4. Preview: High-crispness data URL for in-browser flip inspection modal.
 *
 * CONNECTED SYSTEMS:
 * - apps/admin/src/app/editor/[templateId]/page.tsx (Download button in TopBar, Preview modal)
 * - apps/user/src/components/ProjectEditor.tsx (Print/Download button in TopBar)
 * - packages/ui/src/editor/TopBar.tsx (Export actions trigger ExportService)
 */

import { StaticCanvas, FabricImage, filters } from 'fabric';
import { PDFDocument } from 'pdf-lib';
import type { DesignDocument, DesignPage } from '@roohae/shared';
import { loadDecodedImage, preloadFabricJSONImages, type ImageBlobFetcher } from './imageCache';
import { pageToFabricJSON } from './serialization';
import type { ExportOptions } from './types';

/** Downloads and previews auto-upscale small designs to at least this width. */
const AUTO_MIN_WIDTH = 1200;
const MAX_AUTO_SCALE = 6;

export class ExportService {
  constructor(
    private readonly resolveAsset: (assetId: string) => string | undefined,
    private readonly fetchImageBlob?: ImageBlobFetcher,
  ) {}

  /**
   * Scale applied when the caller does not choose one: documents narrower
   * than AUTO_MIN_WIDTH render proportionally larger (same quality as the
   * preview); documents at or above it render at native resolution.
   * Width and height always scale together — aspect ratio is preserved.
   */
  static autoScaleFor(doc: DesignDocument): number {
    return Math.max(1, Math.min(MAX_AUTO_SCALE, AUTO_MIN_WIDTH / doc.width));
  }

  private async renderPage(
    doc: DesignDocument,
    page: DesignPage,
    format: 'png' | 'jpeg',
    scale: number,
  ): Promise<string> {
    const el = document.createElement('canvas');
    const canvas = new StaticCanvas(el, {
      width: doc.width,
      height: doc.height,
      backgroundColor: page.background,
      enableRetinaScaling: false,
    });
    try {
      const preparedJson = await preloadFabricJSONImages(
        pageToFabricJSON(page, this.resolveAsset),
        this.fetchImageBlob,
      );
      await canvas.loadFromJSON(preparedJson);

      // Explicitly apply background (same logic as RoohaeEditor)
      canvas.backgroundColor = page.background;
      if (page.backgroundAssetId) {
        const url = this.resolveAsset(page.backgroundAssetId);
        if (url) {
          const el = await loadDecodedImage(url, 'anonymous', this.fetchImageBlob);
          const img = new FabricImage(el, {
            ...(el.crossOrigin ? { crossOrigin: el.crossOrigin as 'anonymous' } : {}),
          });
          const settings = page.backgroundImageSettings ?? { fit: 'fill', opacity: 100, blur: 0 };
          
          img.set({ opacity: settings.opacity / 100 });
          
          if (settings.blur > 0) {
            img.filters.push(new filters.Blur({ blur: settings.blur / 20 }));
            img.applyFilters();
          }

          const canvasWidth = doc.width;
          const canvasHeight = doc.height;
          const imgWidth = img.width || 1;
          const imgHeight = img.height || 1;
          
          let scaleX = 1;
          let scaleY = 1;

          switch (settings.fit) {
            case 'fit': {
              const scale = Math.min(canvasWidth / imgWidth, canvasHeight / imgHeight);
              scaleX = scale;
              scaleY = scale;
              break;
            }
            case 'fill': {
              const scale = Math.max(canvasWidth / imgWidth, canvasHeight / imgHeight);
              scaleX = scale;
              scaleY = scale;
              break;
            }
            case 'stretch': {
              scaleX = canvasWidth / imgWidth;
              scaleY = canvasHeight / imgHeight;
              break;
            }
          }

          img.set({
            scaleX,
            scaleY,
            originX: 'center',
            originY: 'center',
            left: canvasWidth / 2,
            top: canvasHeight / 2,
          });
          
          canvas.backgroundImage = img;
        }
      }

      canvas.renderAll();
      return canvas.toDataURL({ format, quality: 1, multiplier: scale });
    } finally {
      void canvas.dispose();
    }
  }

  // EXPORT PIPELINE:
  // Main export method handling single/multi-page image downloads or compiled 300 DPI multi-page PDF generation.
  // Triggered by: TopBar Export dropdown selection (PNG, JPG, PDF).
  async export(doc: DesignDocument, options: ExportOptions): Promise<void> {
    const scale = options.scale ?? ExportService.autoScaleFor(doc);
    const pageIndexes = options.pages ?? doc.pages.map((_, i) => i);
    const name = options.fileName ?? 'design';

    if (options.format === 'pdf') {
      // PDF EXPORT:
      // Constructs a vector PDF document using pdf-lib with physical page sizing calculated at 300 DPI.
      const pdf = await PDFDocument.create();
      for (const index of pageIndexes) {
        const page = doc.pages[index];
        if (!page) continue;
        const dataUrl = await this.renderPage(doc, page, 'png', scale);
        const png = await pdf.embedPng(dataUrl);
        // 300 DPI px → 72 pt PDF points, preserving physical dimensions.
        const ptWidth = (doc.width / 300) * 72;
        const ptHeight = (doc.height / 300) * 72;
        const pdfPage = pdf.addPage([ptWidth, ptHeight]);
        pdfPage.drawImage(png, { x: 0, y: 0, width: ptWidth, height: ptHeight });
      }
      const bytes = await pdf.save();
      const arrayBuffer = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(arrayBuffer).set(bytes);
      downloadBlob(new Blob([arrayBuffer], { type: 'application/pdf' }), `${name}.pdf`);
      return;
    }

    // IMAGE EXPORT (PNG / JPG):
    // Renders each requested design page to high-res data URL and triggers browser file download.
    const format = options.format === 'jpg' ? 'jpeg' : 'png';
    for (const index of pageIndexes) {
      const page = doc.pages[index];
      if (!page) continue;
      const dataUrl = await this.renderPage(doc, page, format, scale);
      const suffix = pageIndexes.length > 1 ? `-page-${index + 1}` : '';
      downloadDataUrl(dataUrl, `${name}${suffix}.${options.format}`);
    }
  }

  /**
   * Render one page to a data URL (used for previews). Small documents are
   * rendered ABOVE native size so the preview stays crisp — text and shapes
   * are vectors, and images re-render from their originals.
   */
  // PREVIEW RENDERER:
  // Generates crisp raster preview data URL for flip inspection modal.
  // Called by: TopBar onPreview button.
  async preview(doc: DesignDocument, pageIndex: number, maxWidth = 1200): Promise<string> {
    const page = doc.pages[pageIndex];
    if (!page) throw new Error(`Page ${pageIndex} does not exist`);
    const scale = Math.max(ExportService.autoScaleFor(doc), Math.min(MAX_AUTO_SCALE, maxWidth / doc.width));
    return this.renderPage(doc, page, 'png', scale);
  }
}

// BROWSER DOWNLOAD: DATA URL
// Creates a temporary anchor tag to prompt client file download.
function downloadDataUrl(dataUrl: string, fileName: string): void {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = fileName;
  link.click();
}

// BROWSER DOWNLOAD: BLOB
// Creates an object URL for PDF binary blobs and triggers client save dialog.
function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
