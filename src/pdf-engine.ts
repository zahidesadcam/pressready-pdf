import pako from "pako";
import {
  PDFArray,
  PDFDocument,
  PDFName,
  PDFNumber,
  StandardFonts,
  cmyk,
  concatTransformationMatrix,
  drawObject,
  popGraphicsState,
  pushGraphicsState,
} from "pdf-lib";

export const PT_PER_INCH = 72;
export const MM_PER_INCH = 25.4;

export function mmToPt(mm: number): number {
  return (mm * PT_PER_INCH) / MM_PER_INCH;
}

export function ptToMm(pt: number): number {
  return (pt * MM_PER_INCH) / PT_PER_INCH;
}

export interface CmykConversionOptions {
  /**
   * Keeps neutral dark blacks (e.g. black body text) on the K plate only
   * (C=0 M=0 Y=0 K=...) to prevent 4-plate registration blur in offset printing.
   */
  preservePureBlack?: boolean;
  /**
   * Maximum Total Ink Coverage percentage (e.g. 300 for FOGRA39 / SWOP coated).
   */
  maxTotalInkPercent?: number;
}

/**
 * Converts an RGBA pixel buffer (4 bytes/pixel) into a DeviceCMYK pixel buffer
 * (4 bytes/pixel: C, M, Y, K in 0..255), compositing transparent pixels over white paper.
 */
export function rgbaToCmykBytes(
  rgba: Uint8Array | Uint8ClampedArray,
  options: CmykConversionOptions = {}
): Uint8Array {
  const preservePureBlack = options.preservePureBlack ?? true;
  const maxInk = Math.max(200, Math.min(400, options.maxTotalInkPercent ?? 300)) / 100;
  const pixelCount = Math.floor(rgba.length / 4);
  const out = new Uint8Array(pixelCount * 4);

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const alpha = rgba[idx + 3] / 255;

    // Composite over white print paper (255, 255, 255)
    const r = Math.round(rgba[idx] * alpha + 255 * (1 - alpha));
    const g = Math.round(rgba[idx + 1] * alpha + 255 * (1 - alpha));
    const b = Math.round(rgba[idx + 2] * alpha + 255 * (1 - alpha));

    // Pure white paper -> zero ink
    if (r >= 254 && g >= 254 && b >= 254) {
      out[idx] = 0;
      out[idx + 1] = 0;
      out[idx + 2] = 0;
      out[idx + 3] = 0;
      continue;
    }

    const maxRgb = Math.max(r, g, b);
    const minRgb = Math.min(r, g, b);

    // Pure neutral dark gray / black -> K-only plate for crisp text & lines
    if (preservePureBlack && maxRgb <= 40 && maxRgb - minRgb <= 8) {
      const avg = (r + g + b) / 3;
      out[idx] = 0;
      out[idx + 1] = 0;
      out[idx + 2] = 0;
      out[idx + 3] = Math.round((1 - avg / 255) * 255);
      continue;
    }

    const rf = r / 255;
    const gf = g / 255;
    const bf = b / 255;

    const k = 1 - Math.max(rf, gf, bf);
    let c = 0;
    let m = 0;
    let y = 0;

    if (k < 1) {
      const denom = 1 - k;
      c = (1 - rf - k) / denom;
      m = (1 - gf - k) / denom;
      y = (1 - bf - k) / denom;
    }

    // Enforce safe Total Ink Coverage (TAC <= 300% default for FOGRA39 / SWOP)
    const totalInk = c + m + y + k;
    if (totalInk > maxInk && totalInk > k) {
      const allowedCmy = Math.max(0, maxInk - k);
      const currentCmy = c + m + y;
      if (currentCmy > 0) {
        const ratio = allowedCmy / currentCmy;
        c *= ratio;
        m *= ratio;
        y *= ratio;
      }
    }

    out[idx] = Math.max(0, Math.min(255, Math.round(c * 255)));
    out[idx + 1] = Math.max(0, Math.min(255, Math.round(m * 255)));
    out[idx + 2] = Math.max(0, Math.min(255, Math.round(y * 255)));
    out[idx + 3] = Math.max(0, Math.min(255, Math.round(k * 255)));
  }

  return out;
}

export interface ScreenPdfPageInput {
  name: string;
  widthPt: number;
  heightPt: number;
  imageBytes: Uint8Array;
  format: "jpg" | "png";
}

export interface ScreenPdfMeta {
  title?: string;
  author?: string;
}

export interface PdfBuildResult {
  bytes: Uint8Array;
  pageCount: number;
  byteLength: number;
}

/**
 * Merges compressed JPEG/PNG pages into an optimized multi-page screen PDF.
 */
export async function buildCompressedScreenPdf(
  pages: ScreenPdfPageInput[],
  meta: ScreenPdfMeta = {}
): Promise<PdfBuildResult> {
  if (pages.length === 0) {
    throw new Error("At least one frame is required to build a PDF.");
  }

  const pdfDoc = await PDFDocument.create();
  if (meta.title?.trim()) pdfDoc.setTitle(meta.title.trim());
  if (meta.author?.trim()) pdfDoc.setAuthor(meta.author.trim());
  pdfDoc.setCreator("PressReady PDF for Figma");
  pdfDoc.setProducer("PressReady PDF (100% Local Engine)");

  for (const item of pages) {
    const page = pdfDoc.addPage([item.widthPt, item.heightPt]);
    const embedded =
      item.format === "jpg"
        ? await pdfDoc.embedJpg(item.imageBytes)
        : await pdfDoc.embedPng(item.imageBytes);

    page.drawImage(embedded, {
      x: 0,
      y: 0,
      width: item.widthPt,
      height: item.heightPt,
    });
  }

  const bytes = await pdfDoc.save({ useObjectStreams: true });
  return {
    bytes,
    pageCount: pages.length,
    byteLength: bytes.byteLength,
  };
}

export interface PrintCmykPageInput {
  name: string;
  /** Final physical trim width in PDF points (excluding bleed). */
  trimWidthPt: number;
  /** Final physical trim height in PDF points (excluding bleed). */
  trimHeightPt: number;
  /** Pixel width of the rasterized frame (covering full BleedBox). */
  pixelWidth: number;
  /** Pixel height of the rasterized frame (covering full BleedBox). */
  pixelHeight: number;
  /** Raw 4-byte-per-pixel DeviceCMYK buffer (C, M, Y, K in 0..255). */
  cmykBytes: Uint8Array;
}

export interface PrintCmykPdfOptions {
  /** Bleed distance in mm on all 4 edges (commonly 0, 3, or 5 mm). */
  bleedMm: number;
  /** Draws vector Registration Black (C=100 M=100 Y=100 K=100) corner crop marks outside TrimBox. */
  cropMarks: boolean;
  /** Prints trim/bleed/DPI/DeviceCMYK info in the outer slug margin when cropMarks is true. */
  pageSlug?: boolean;
  dpi?: number;
  title?: string;
}

function toWinAnsiSafe(input: string): string {
  const map: Record<string, string> = {
    ğ: "g", Ğ: "G", ş: "s", Ş: "S", ı: "i", İ: "I",
    ç: "c", Ç: "C", ö: "o", Ö: "O", ü: "u", Ü: "U",
    "—": "-", "–": "-", "×": "x", "…": "...",
  };
  return input
    .replace(/[ğĞşŞıİçÇöÖüÜ—–×…]/g, (ch) => map[ch] ?? ch)
    .replace(/[^\x20-\x7E]/g, "");
}

function makePdfBox(
  pdfDoc: PDFDocument,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): PDFArray {
  const arr = PDFArray.withContext(pdfDoc.context);
  arr.push(PDFNumber.of(Number(x0.toFixed(3))));
  arr.push(PDFNumber.of(Number(y0.toFixed(3))));
  arr.push(PDFNumber.of(Number(x1.toFixed(3))));
  arr.push(PDFNumber.of(Number(y1.toFixed(3))));
  return arr;
}

/**
 * Builds a real Print-Ready /DeviceCMYK PDF with Flate-compressed CMYK image XObjects,
 * PDF/X-compatible MediaBox / BleedBox / TrimBox coordinates, and crisp vector crop marks.
 */
export async function buildPrintCmykPdf(
  pages: PrintCmykPageInput[],
  options: PrintCmykPdfOptions
): Promise<PdfBuildResult> {
  if (pages.length === 0) {
    throw new Error("At least one frame is required to build a print PDF.");
  }

  const pdfDoc = await PDFDocument.create();
  if (options.title?.trim()) pdfDoc.setTitle(options.title.trim());
  pdfDoc.setCreator("PressReady PDF for Figma");
  pdfDoc.setProducer("PressReady PDF (DeviceCMYK Local Print Engine)");

  const bleedPt = Math.max(0, mmToPt(options.bleedMm));
  const markMarginPt = options.cropMarks ? mmToPt(9) : 0;
  const slugFont =
    options.cropMarks && options.pageSlug
      ? await pdfDoc.embedFont(StandardFonts.Helvetica)
      : null;

  const registrationBlack = cmyk(1, 1, 1, 1);

  for (let i = 0; i < pages.length; i++) {
    const item = pages[i];
    const expectedLen = item.pixelWidth * item.pixelHeight * 4;
    if (item.cmykBytes.byteLength !== expectedLen) {
      throw new Error(
        `CMYK buffer size mismatch on "${item.name}": expected ${expectedLen} bytes, got ${item.cmykBytes.byteLength}.`
      );
    }

    const bleedWidthPt = item.trimWidthPt + bleedPt * 2;
    const bleedHeightPt = item.trimHeightPt + bleedPt * 2;
    const mediaWidthPt = bleedWidthPt + markMarginPt * 2;
    const mediaHeightPt = bleedHeightPt + markMarginPt * 2;

    const page = pdfDoc.addPage([mediaWidthPt, mediaHeightPt]);

    // Set exact print-production boxes (MediaBox, BleedBox, TrimBox)
    const bleedX0 = markMarginPt;
    const bleedY0 = markMarginPt;
    const bleedX1 = markMarginPt + bleedWidthPt;
    const bleedY1 = markMarginPt + bleedHeightPt;

    const trimX0 = markMarginPt + bleedPt;
    const trimY0 = markMarginPt + bleedPt;
    const trimX1 = trimX0 + item.trimWidthPt;
    const trimY1 = trimY0 + item.trimHeightPt;

    page.node.set(
      PDFName.of("MediaBox"),
      makePdfBox(pdfDoc, 0, 0, mediaWidthPt, mediaHeightPt)
    );
    page.node.set(
      PDFName.of("BleedBox"),
      makePdfBox(pdfDoc, bleedX0, bleedY0, bleedX1, bleedY1)
    );
    page.node.set(
      PDFName.of("TrimBox"),
      makePdfBox(pdfDoc, trimX0, trimY0, trimX1, trimY1)
    );

    // Deflate-compress raw DeviceCMYK pixel buffer and embed as native Image XObject
    const compressedCmyk = pako.deflate(item.cmykBytes, { level: 6 });
    const imageStream = pdfDoc.context.stream(compressedCmyk, {
      Type: "XObject",
      Subtype: "Image",
      Width: item.pixelWidth,
      Height: item.pixelHeight,
      ColorSpace: "DeviceCMYK",
      BitsPerComponent: 8,
      Filter: "FlateDecode",
    });
    const imageRef = pdfDoc.context.register(imageStream);
    const xObjectName = `ImCmyk${i + 1}`;
    page.node.setXObject(PDFName.of(xObjectName), imageRef);

    // Draw the CMYK XObject spanning the full BleedBox
    page.pushOperators(
      pushGraphicsState(),
      concatTransformationMatrix(bleedWidthPt, 0, 0, bleedHeightPt, bleedX0, bleedY0),
      drawObject(xObjectName),
      popGraphicsState()
    );

    // Vector Registration Black crop marks outside TrimBox (never overlapping bleed!)
    if (options.cropMarks) {
      const offsetPt = Math.max(bleedPt + mmToPt(1.5), mmToPt(3));
      const markLenPt = mmToPt(5);
      const strokePt = 0.35;

      const drawMark = (x1: number, y1: number, x2: number, y2: number) => {
        page.drawLine({
          start: { x: x1, y: y1 },
          end: { x: x2, y: y2 },
          thickness: strokePt,
          color: registrationBlack,
        });
      };

      // Bottom-left corner
      drawMark(trimX0 - offsetPt - markLenPt, trimY0, trimX0 - offsetPt, trimY0);
      drawMark(trimX0, trimY0 - offsetPt - markLenPt, trimX0, trimY0 - offsetPt);

      // Bottom-right corner
      drawMark(trimX1 + offsetPt, trimY0, trimX1 + offsetPt + markLenPt, trimY0);
      drawMark(trimX1, trimY0 - offsetPt - markLenPt, trimX1, trimY0 - offsetPt);

      // Top-left corner
      drawMark(trimX0 - offsetPt - markLenPt, trimY1, trimX0 - offsetPt, trimY1);
      drawMark(trimX0, trimY1 + offsetPt, trimX0, trimY1 + offsetPt + markLenPt);

      // Top-right corner
      drawMark(trimX1 + offsetPt, trimY1, trimX1 + offsetPt + markLenPt, trimY1);
      drawMark(trimX1, trimY1 + offsetPt, trimX1, trimY1 + offsetPt + markLenPt);

      if (slugFont) {
        const trimWmm = ptToMm(item.trimWidthPt).toFixed(1);
        const trimHmm = ptToMm(item.trimHeightPt).toFixed(1);
        const safeName = toWinAnsiSafe(item.name).trim().slice(0, 32) || `Page ${i + 1}`;
        const slugText = `${safeName}  |  Trim: ${trimWmm}x${trimHmm}mm  |  Bleed: ${options.bleedMm}mm  |  ${options.dpi ?? 300} DPI  |  DeviceCMYK`;
        // Offset right of the bottom-left vertical crop mark so text never overlaps marks
        page.drawText(slugText, {
          x: trimX0 + mmToPt(4),
          y: mmToPt(2.4),
          size: 5.5,
          font: slugFont,
          color: cmyk(0, 0, 0, 0.85),
        });
      }
    }
  }

  const bytes = await pdfDoc.save({ useObjectStreams: false });
  return {
    bytes,
    pageCount: pages.length,
    byteLength: bytes.byteLength,
  };
}
