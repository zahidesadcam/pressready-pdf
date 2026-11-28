import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import pako from "pako";
import { PDFDocument, PDFName, PDFRawStream } from "pdf-lib";
import {
  buildCompressedScreenPdf,
  buildPrintCmykPdf,
  mmToPt,
  rgbaToCmykBytes,
} from "../src/pdf-engine";

// Minimal valid 1x1 RGB PNG for Screen PDF test
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function buildTestRgbaBitmap(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      if (y < height / 4) {
        // Pure white paper background
        buf[idx] = 255; buf[idx + 1] = 255; buf[idx + 2] = 255; buf[idx + 3] = 255;
      } else if (y < height / 2) {
        // Pure black text band (should map to K-only: 0,0,0,255)
        buf[idx] = 8; buf[idx + 1] = 8; buf[idx + 2] = 8; buf[idx + 3] = 255;
      } else if (x < width / 2) {
        // Saturated emerald brand color
        buf[idx] = 16; buf[idx + 1] = 185; buf[idx + 2] = 129; buf[idx + 3] = 255;
      } else {
        // Deep rich dark red/maroon (tests ink coverage cap <= 300%)
        buf[idx] = 45; buf[idx + 1] = 10; buf[idx + 2] = 35; buf[idx + 3] = 255;
      }
    }
  }
  return buf;
}

async function main() {
  let checks = 0;

  // 1. Unit test RGBA -> CMYK conversion (white, pure black K-only, TAC <= 300%)
  const samplePixels = new Uint8Array([
    255, 255, 255, 255, // white -> 0,0,0,0
    0, 0, 0, 255,       // black -> 0,0,0,255 (K-only!)
    255, 0, 0, 255,     // pure red -> 0,255,255,0
    30, 10, 40, 255,    // very dark color -> capped <= 300% ink
    0, 0, 0, 0,         // transparent -> composites over white paper -> 0,0,0,0
  ]);
  const cmykSample = rgbaToCmykBytes(samplePixels, {
    preservePureBlack: true,
    maxTotalInkPercent: 300,
  });

  assert.deepEqual([...cmykSample.slice(0, 4)], [0, 0, 0, 0], "White must use zero ink");
  assert.deepEqual([...cmykSample.slice(4, 8)], [0, 0, 0, 255], "Pure black must stay K-only");
  assert.deepEqual([...cmykSample.slice(8, 12)], [0, 255, 255, 0], "Pure red -> M=255 Y=255");
  const darkInkPercent =
    ((cmykSample[12] + cmykSample[13] + cmykSample[14] + cmykSample[15]) / 255) * 100;
  assert.ok(darkInkPercent <= 301, `Total ink coverage exceeded 300%: ${darkInkPercent.toFixed(1)}%`);
  assert.deepEqual([...cmykSample.slice(16, 20)], [0, 0, 0, 0], "Transparent composites over white");
  checks += 5;

  // 2. Build real Print-Ready A4 CMYK PDF with 3mm bleed + vector crop marks
  const trimW = mmToPt(210);
  const trimH = mmToPt(297);
  const pixW = 240;
  const pixH = 340;
  const cmykBitmap = rgbaToCmykBytes(buildTestRgbaBitmap(pixW, pixH), {
    preservePureBlack: true,
    maxTotalInkPercent: 300,
  });

  const printResult = await buildPrintCmykPdf(
    [
      {
        name: "Broşür Kapağı — A4 🖨️",
        trimWidthPt: trimW,
        trimHeightPt: trimH,
        pixelWidth: pixW,
        pixelHeight: pixH,
        cmykBytes: cmykBitmap,
      },
    ],
    {
      bleedMm: 3,
      cropMarks: true,
      pageSlug: true,
      dpi: 300,
      title: "PressReady A4 CMYK Verification",
    }
  );

  assert.equal(printResult.pageCount, 1);
  assert.ok(printResult.byteLength > 1000, "Print PDF should be > 1 KB");

  // Reload in pdf-lib to verify PDF structural validity
  const loadedPrint = await PDFDocument.load(printResult.bytes);
  assert.equal(loadedPrint.getPageCount(), 1);
  const page0 = loadedPrint.getPage(0);

  const rawLatin1 = Buffer.from(printResult.bytes).toString("latin1");
  assert.ok(rawLatin1.includes("/ColorSpace /DeviceCMYK"), "Missing /DeviceCMYK color space");
  assert.ok(rawLatin1.includes("/Filter /FlateDecode"), "Missing /FlateDecode compression");
  assert.ok(rawLatin1.includes("/TrimBox"), "Missing /TrimBox");
  assert.ok(rawLatin1.includes("/BleedBox"), "Missing /BleedBox");
  assert.ok(rawLatin1.includes("/MediaBox"), "Missing /MediaBox");

  // Decompress page content stream(s) to verify vector Registration Black crop marks ("1 1 1 1 K")
  const contentsEntry = page0.node.lookup(PDFName.of("Contents"));
  assert.ok(contentsEntry, "Missing page Contents stream");
  let decodedContent = "";
  const streamCandidates =
    contentsEntry instanceof PDFRawStream
      ? [contentsEntry]
      : "asArray" in contentsEntry
        ? (contentsEntry as { asArray: () => unknown[] })
            .asArray()
            .map((ref) => loadedPrint.context.lookup(ref as never))
            .filter((obj): obj is PDFRawStream => obj instanceof PDFRawStream)
        : [];
  for (const s of streamCandidates) {
    try {
      decodedContent += Buffer.from(pako.inflate(s.contents)).toString("latin1") + "\n";
    } catch {
      decodedContent += Buffer.from(s.contents).toString("latin1") + "\n";
    }
  }
  assert.ok(
    decodedContent.includes("1 1 1 1 K"),
    `Missing Registration Black (1 1 1 1 K) crop marks in content stream:\n${decodedContent.slice(0, 400)}`
  );
  assert.ok(decodedContent.includes("/ImCmyk1 Do"), "Missing CMYK XObject draw command (/ImCmyk1 Do)");

  // Verify exact TrimBox dimensions match A4 (210x297mm) within 0.05pt
  const trimBox = page0.node.lookup(PDFName.of("TrimBox"));
  assert.ok(trimBox, "TrimBox lookup failed");
  const tbStr = trimBox.toString();
  const nums = tbStr.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
  assert.equal(nums.length, 4, `Unexpected TrimBox: ${tbStr}`);
  const actualTrimW = nums[2] - nums[0];
  const actualTrimH = nums[3] - nums[1];
  assert.ok(Math.abs(actualTrimW - trimW) < 0.05, `TrimBox width mismatch: ${actualTrimW} vs ${trimW}`);
  assert.ok(Math.abs(actualTrimH - trimH) < 0.05, `TrimBox height mismatch: ${actualTrimH} vs ${trimH}`);
  checks += 10;

  // Save sample output for manual inspection if desired
  const outDir = path.join(process.cwd(), "out");
  fs.mkdirSync(outDir, { recursive: true });
  const samplePath = path.join(outDir, "sample-a4-cmyk-print.pdf");
  fs.writeFileSync(samplePath, printResult.bytes);

  // 3. Build multi-page Compressed Screen PDF
  const screenResult = await buildCompressedScreenPdf(
    [
      { name: "Slide 1", widthPt: 1920, heightPt: 1080, imageBytes: TINY_PNG, format: "png" },
      { name: "Slide 2", widthPt: 1920, heightPt: 1080, imageBytes: TINY_PNG, format: "png" },
    ],
    { title: "Pitch Deck", author: "PressReady PDF" }
  );
  const loadedScreen = await PDFDocument.load(screenResult.bytes);
  assert.equal(loadedScreen.getPageCount(), 2);
  assert.equal(loadedScreen.getTitle(), "Pitch Deck");
  checks += 2;

  console.log(
    `PASS: All ${checks} PDF engine checks succeeded! Sample CMYK PDF written to ${samplePath} (${(
      printResult.byteLength / 1024
    ).toFixed(1)} KB)`
  );
}

main().catch((err) => {
  console.error("PDF ENGINE VERIFICATION FAILED:", err);
  process.exit(1);
});
