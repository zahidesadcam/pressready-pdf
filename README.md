# PressReady PDF — Compress & CMYK Print (Figma Plugin)

100% local Figma plugin that combines:
1. **Free Print Preflight Scanner** — flags `<300 DPI` images, trim-edge text (`safe margin`), tiny `<6pt` text, and `<0.25pt` hairlines, with 1-click jump to the exact Figma layer.
2. **Compressed Multi-Page Screen PDF** — merge and reorder frames with quality-controlled JPEG compression and live MB savings.
3. **Print-Ready `/DeviceCMYK` PDF Export** — 300 DPI rasterization, true `/DeviceCMYK` Flate-compressed streams, K-only pure black text preservation, 300% total ink coverage cap, PDF `MediaBox` / `BleedBox` / `TrimBox`, and crisp vector Registration Black crop marks.

## Development & Verification

```bash
npm install
npm run typecheck
npm run test:pdf
npm run build
```

## Load in Figma Desktop

1. Open **Figma Desktop** and open any design file.
2. Go to **Plugins → Development → Import plugin from manifest...**
3. Select `manifest.json` from this folder (`PressReadyPDF/manifest.json`).
4. Run **PressReady PDF — Compress & CMYK Print** from **Plugins → Development**.
