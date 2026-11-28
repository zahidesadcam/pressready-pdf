import {
  buildCompressedScreenPdf,
  buildPrintCmykPdf,
  mmToPt,
  rgbaToCmykBytes,
} from "./pdf-engine";
import type {
  ExportedFramePayload,
  FrameInfo,
  PluginTab,
  PluginToUiMessage,
  PreflightIssue,
  PrintExportRequest,
  QuotaStatus,
  ScreenExportRequest,
  UiToPluginMessage,
} from "./types";

interface SelectableFrame extends FrameInfo {
  checked: boolean;
}

let frames: SelectableFrame[] = [];
let quota: QuotaStatus | null = null;
let documentName = "export";
let busy = false;

function send(msg: UiToPluginMessage): void {
  parent.postMessage({ pluginMessage: msg }, "*");
}

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeFilename(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "pressready-export"
  );
}

function showToast(level: "info" | "success" | "error", message: string): void {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast ${level === "success" ? "toast-success" : level === "error" ? "toast-error" : ""}`;
  el.hidden = false;
  window.setTimeout(() => {
    if (el.textContent === message) el.hidden = true;
  }, 4500);
}

function setProgress(visible: boolean, label = "", pct = 0): void {
  const wrap = $("progress-wrap");
  wrap.hidden = !visible;
  if (visible) {
    $("progress-label").textContent = label;
    $("progress-pct").textContent = `${Math.round(pct)}%`;
    ($("progress-bar") as HTMLProgressElement).value = Math.max(0, Math.min(100, pct));
  }
}

function setBusy(nextBusy: boolean): void {
  busy = nextBusy;
  ($("btn-export-screen") as HTMLButtonElement).disabled = busy || getCheckedFrameIds().length === 0;
  ($("btn-export-print") as HTMLButtonElement).disabled = busy || getCheckedFrameIds().length === 0;
  ($("btn-scan") as HTMLButtonElement).disabled = busy;
}

function getCheckedFrameIds(): string[] {
  return frames.filter((f) => f.checked).map((f) => f.id);
}

// ---------------------------------------------------------------------------
// Tabs with accessible keyboard navigation
// ---------------------------------------------------------------------------
const tabButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
const tabPanels: Record<PluginTab, HTMLElement> = {
  preflight: $("panel-preflight"),
  compress: $("panel-compress"),
  print: $("panel-print"),
};

function selectTab(target: PluginTab): void {
  for (const btn of tabButtons) {
    const tab = btn.dataset.tab as PluginTab;
    const active = tab === target;
    btn.setAttribute("aria-selected", active ? "true" : "false");
    btn.toggleAttribute("focusgroupstart", active);
  }
  (Object.keys(tabPanels) as PluginTab[]).forEach((key) => {
    const panel = tabPanels[key];
    const active = key === target;
    panel.hidden = !active;
    if (active) panel.setAttribute("tabindex", "0");
    else panel.removeAttribute("tabindex");
  });
}

for (const btn of tabButtons) {
  btn.addEventListener("click", () => {
    selectTab(btn.dataset.tab as PluginTab);
  });
  // Arrow-key roving fallback when native `focusgroup` is not supported
  btn.addEventListener("keydown", (ev) => {
    const idx = tabButtons.indexOf(btn);
    if (ev.key === "ArrowRight") {
      ev.preventDefault();
      const next = tabButtons[(idx + 1) % tabButtons.length];
      next.focus();
      selectTab(next.dataset.tab as PluginTab);
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      const prev = tabButtons[(idx - 1 + tabButtons.length) % tabButtons.length];
      prev.focus();
      selectTab(prev.dataset.tab as PluginTab);
    }
  });
}

// ---------------------------------------------------------------------------
// Frame List Rendering & Reordering
// ---------------------------------------------------------------------------
function renderFrameLists(): void {
  const checkedCount = getCheckedFrameIds().length;
  $("screen-count").textContent = String(checkedCount);
  $("print-count").textContent = String(checkedCount);

  const renderInto = (containerId: string) => {
    const container = $(containerId);
    if (frames.length === 0) {
      container.innerHTML =
        '<div class="empty-state">No frames found on this page. Select frames or create a print frame from the Preflight tab.</div>';
      return;
    }

    container.innerHTML = frames
      .map(
        (f, i) => `
      <div class="frame-row" data-idx="${i}">
        <label class="frame-left">
          <input type="checkbox" data-toggle-idx="${i}" ${f.checked ? "checked" : ""} />
          <div class="frame-meta">
            <div class="frame-name" title="${escapeHtml(f.name)}">${escapeHtml(f.name)}</div>
            <div class="frame-dims">${f.width}×${f.height} px · ${f.widthMm}×${f.heightMm} mm</div>
          </div>
        </label>
        <div class="frame-actions">
          <button type="button" class="btn-order" data-move-up="${i}" ${i === 0 ? "disabled" : ""} aria-label="Move up">↑</button>
          <button type="button" class="btn-order" data-move-down="${i}" ${i === frames.length - 1 ? "disabled" : ""} aria-label="Move down">↓</button>
        </div>
      </div>`
      )
      .join("");

    container.querySelectorAll<HTMLInputElement>("[data-toggle-idx]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const idx = Number(cb.dataset.toggleIdx);
        frames[idx].checked = cb.checked;
        renderFrameLists();
      });
    });

    container.querySelectorAll<HTMLButtonElement>("[data-move-up]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.moveUp);
        if (idx > 0) {
          [frames[idx - 1], frames[idx]] = [frames[idx], frames[idx - 1]];
          renderFrameLists();
        }
      });
    });

    container.querySelectorAll<HTMLButtonElement>("[data-move-down]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.moveDown);
        if (idx < frames.length - 1) {
          [frames[idx + 1], frames[idx]] = [frames[idx], frames[idx + 1]];
          renderFrameLists();
        }
      });
    });
  };

  renderInto("screen-frame-list");
  renderInto("print-frame-list");
  setBusy(busy);
}

function renderQuota(): void {
  const pill = $("btn-pro-badge");
  const totalExports = quota ? quota.screenUsed + quota.printUsed : 0;
  pill.textContent = totalExports > 0 ? `Free Beta · ${totalExports} exported` : "Free Beta · Unlimited";
}

function renderPreflightResult(
  issues: PreflightIssue[],
  scannedFrames: number,
  scannedNodes: number
): void {
  const errCount = issues.filter((i) => i.severity === "error").length;
  const warnCount = issues.filter((i) => i.severity === "warning").length;

  const summary = $("pf-summary");
  summary.hidden = false;
  summary.innerHTML = `
    <span class="chip">${scannedFrames} frame(s) · ${scannedNodes} layers</span>
    ${errCount > 0 ? `<span class="chip chip-err">${errCount} Critical</span>` : ""}
    ${warnCount > 0 ? `<span class="chip chip-warn">${warnCount} Warning</span>` : ""}
    ${issues.length === 0 ? '<span class="chip chip-ok">✓ Print-ready — 0 issues</span>' : ""}
  `;

  const list = $("pf-issues");
  if (issues.length === 0) {
    list.innerHTML =
      '<div class="empty-state">All scanned frames passed DPI, safe-margin, font size, and stroke checks!</div>';
    return;
  }

  list.innerHTML = issues
    .map(
      (issue) => `
      <button type="button" class="issue-item issue-${issue.severity}" data-focus-node="${escapeHtml(issue.nodeId)}">
        <div class="issue-top">
          <span>${escapeHtml(issue.title)}</span>
          <span class="issue-node">${escapeHtml(issue.nodeName.slice(0, 22))}</span>
        </div>
        <p class="issue-detail">${escapeHtml(issue.frameName)} — ${escapeHtml(issue.detail)}</p>
      </button>`
    )
    .join("");

  list.querySelectorAll<HTMLButtonElement>("[data-focus-node]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nodeId = btn.dataset.focusNode;
      if (nodeId) send({ type: "FOCUS_NODE", nodeId });
    });
  });
}

// ---------------------------------------------------------------------------
// Client-Side Canvas Decoders & Download Helper (100% Local!)
// ---------------------------------------------------------------------------
async function decodePngToCanvas(pngBytes: Uint8Array): Promise<HTMLCanvasElement> {
  const copy = new Uint8Array(pngBytes.byteLength);
  copy.set(pngBytes);
  const blob = new Blob([copy.buffer], { type: "image/png" });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode PNG frame in browser."));
      el.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable.");
    // White background prevents transparent areas turning black in JPEG / print
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function pngToCompressedJpeg(pngBytes: Uint8Array, quality: number): Promise<Uint8Array> {
  const canvas = await decodePngToCanvas(pngBytes);
  const jpegBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("JPEG compression failed."))),
      "image/jpeg",
      quality
    );
  });
  const ab = await jpegBlob.arrayBuffer();
  return new Uint8Array(ab);
}

async function pngToCmykPixels(
  pngBytes: Uint8Array,
  preservePureBlack: boolean
): Promise<{ width: number; height: number; cmykBytes: Uint8Array }> {
  const canvas = await decodePngToCanvas(pngBytes);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const cmykBytes = rgbaToCmykBytes(imageData.data, {
    preservePureBlack,
    maxTotalInkPercent: 300,
  });
  return { width: canvas.width, height: canvas.height, cmykBytes };
}

function triggerPdfDownload(pdfBytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(pdfBytes.byteLength);
  copy.set(pdfBytes);
  const blob = new Blob([copy.buffer], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".pdf") ? filename : `${filename}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

async function handleScreenExportData(
  exported: ExportedFramePayload[],
  req: ScreenExportRequest
): Promise<void> {
  try {
    let rawPngTotal = 0;
    const pages = [];

    for (let i = 0; i < exported.length; i++) {
      const f = exported[i];
      rawPngTotal += f.pngBytes.byteLength;
      setProgress(
        true,
        `Compressing page ${i + 1}/${exported.length}: ${f.name}`,
        ((i + 1) / (exported.length + 1)) * 100
      );
      const jpgBytes = await pngToCompressedJpeg(f.pngBytes, req.quality);
      pages.push({
        name: f.name,
        widthPt: f.widthPt,
        heightPt: f.heightPt,
        imageBytes: jpgBytes,
        format: "jpg" as const,
      });
    }

    setProgress(true, "Assembling optimized PDF…", 95);
    const result = await buildCompressedScreenPdf(pages, {
      title: req.title,
      author: req.author,
    });

    const filename = `${sanitizeFilename(req.title || documentName)}-compressed.pdf`;
    triggerPdfDownload(result.bytes, filename);

    const savedPct =
      rawPngTotal > 0 ? Math.max(0, Math.round((1 - result.byteLength / rawPngTotal) * 100)) : 0;
    const card = $("screen-savings");
    card.hidden = false;
    card.innerHTML = `<strong>Exported ${result.pageCount} page(s)</strong> · Raw PNGs ${formatBytes(
      rawPngTotal
    )} → <strong>${formatBytes(result.byteLength)}</strong> (${savedPct}% smaller)`;

    send({ type: "RECORD_EXPORT_DONE", mode: "screen" });
    showToast("success", `Saved ${filename} (${formatBytes(result.byteLength)}).`);
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : "Screen PDF build failed.");
  } finally {
    setProgress(false);
    setBusy(false);
  }
}

async function handlePrintExportData(
  exported: ExportedFramePayload[],
  req: PrintExportRequest
): Promise<void> {
  try {
    const bleedPt = mmToPt(req.bleedMm);
    const pages = [];

    for (let i = 0; i < exported.length; i++) {
      const f = exported[i];
      setProgress(
        true,
        `Converting page ${i + 1}/${exported.length} to DeviceCMYK…`,
        ((i + 1) / (exported.length + 1)) * 100
      );
      const { width, height, cmykBytes } = await pngToCmykPixels(
        f.pngBytes,
        req.preservePureBlack
      );

      // If frame already includes bleed (width > 2*bleed), compute TrimBox inside it
      const hasBleedRoom = f.widthPt > bleedPt * 2 + 10 && f.heightPt > bleedPt * 2 + 10;
      const trimWidthPt = hasBleedRoom ? f.widthPt - bleedPt * 2 : f.widthPt;
      const trimHeightPt = hasBleedRoom ? f.heightPt - bleedPt * 2 : f.heightPt;

      pages.push({
        name: f.name,
        trimWidthPt,
        trimHeightPt,
        pixelWidth: width,
        pixelHeight: height,
        cmykBytes,
      });
    }

    setProgress(true, "Writing DeviceCMYK PDF + TrimBox + Crop Marks…", 95);
    const result = await buildPrintCmykPdf(pages, {
      bleedMm: req.bleedMm,
      cropMarks: req.cropMarks,
      pageSlug: req.pageSlug,
      dpi: req.dpi,
      title: req.title || documentName,
    });

    const filename = `${sanitizeFilename(req.title || documentName)}-CMYK-${req.dpi}dpi.pdf`;
    triggerPdfDownload(result.bytes, filename);

    const card = $("print-result-card");
    card.hidden = false;
    card.innerHTML = `<strong>Print-Ready DeviceCMYK PDF</strong> · ${result.pageCount} page(s) · ${req.dpi} DPI · ${req.bleedMm}mm Bleed · ${
      req.cropMarks ? "Vector Crop Marks" : "No Marks"
    } · <strong>${formatBytes(result.byteLength)}</strong>`;

    send({ type: "RECORD_EXPORT_DONE", mode: "print" });
    showToast("success", `Saved ${filename} (${formatBytes(result.byteLength)}).`);
  } catch (err) {
    showToast("error", err instanceof Error ? err.message : "CMYK PDF build failed.");
  } finally {
    setProgress(false);
    setBusy(false);
  }
}

// ---------------------------------------------------------------------------
// Wire UI Events
// ---------------------------------------------------------------------------
const qualityInput = $("screen-quality") as HTMLInputElement;
qualityInput.addEventListener("input", () => {
  $("screen-quality-val").textContent = `${qualityInput.value}%`;
});

$("btn-scan").addEventListener("click", () => {
  const bleedMm = Number(($("pf-bleed") as HTMLSelectElement).value);
  const safeMarginMm = Number(($("pf-safe") as HTMLSelectElement).value);
  const targetDpi = Number(($("pf-dpi") as HTMLSelectElement).value);
  send({ type: "RUN_PREFLIGHT", bleedMm, safeMarginMm, targetDpi });
});

$("btn-create-frame").addEventListener("click", () => {
  const presetId = ($("preset-select") as HTMLSelectElement).value;
  const bleedMm = Number(($("pf-bleed") as HTMLSelectElement).value);
  send({ type: "CREATE_PRINT_FRAME", presetId, bleedMm });
});

document.querySelectorAll("[data-refresh-frames]").forEach((btn) => {
  btn.addEventListener("click", () => send({ type: "REFRESH_SELECTION" }));
});

$("btn-export-screen").addEventListener("click", () => {
  const frameIds = getCheckedFrameIds();
  if (frameIds.length === 0 || busy) return;
  setBusy(true);
  setProgress(true, "Requesting frames from Figma…", 10);
  send({
    type: "REQUEST_SCREEN_EXPORT",
    payload: {
      frameIds,
      scale: Number(($("screen-scale") as HTMLSelectElement).value) as 1 | 1.5 | 2,
      quality: Number(qualityInput.value) / 100,
      title: ($("screen-title") as HTMLInputElement).value.trim(),
      author: ($("screen-author") as HTMLInputElement).value.trim(),
    },
  });
});

$("btn-export-print").addEventListener("click", () => {
  const frameIds = getCheckedFrameIds();
  if (frameIds.length === 0 || busy) return;
  setBusy(true);
  setProgress(true, "Requesting print frames from Figma…", 10);
  send({
    type: "REQUEST_PRINT_EXPORT",
    payload: {
      frameIds,
      dpi: Number(($("print-dpi") as HTMLSelectElement).value) as 150 | 300,
      bleedMm: Number(($("print-bleed") as HTMLSelectElement).value),
      cropMarks: ($("print-crops") as HTMLInputElement).checked,
      pageSlug: ($("print-slug") as HTMLInputElement).checked,
      preservePureBlack: ($("print-pure-black") as HTMLInputElement).checked,
      title: documentName,
    },
  });
});

// About / Privacy Dialog
const proDialog = $("pro-dialog") as HTMLDialogElement;
$("btn-pro-badge").addEventListener("click", () => proDialog.showModal());
$("btn-close-dialog").addEventListener("click", () => proDialog.close());
proDialog.addEventListener("click", (ev) => {
  if (ev.target === proDialog) proDialog.close();
});

// Plugin Messages
window.onmessage = (event: MessageEvent<{ pluginMessage?: PluginToUiMessage }>) => {
  const msg = event.data?.pluginMessage;
  if (!msg) return;

  switch (msg.type) {
    case "STATE_UPDATE": {
      documentName = msg.documentName;
      quota = msg.quota;
      const prevChecked = new Map(frames.map((f) => [f.id, f.checked]));
      frames = msg.frames.map((f) => ({
        ...f,
        checked: prevChecked.has(f.id) ? Boolean(prevChecked.get(f.id)) : true,
      }));
      renderFrameLists();
      renderQuota();
      break;
    }
    case "PREFLIGHT_RESULT": {
      renderPreflightResult(msg.issues, msg.scannedFrames, msg.scannedNodes);
      break;
    }
    case "EXPORT_PROGRESS": {
      const pct = Math.max(5, Math.min(85, (msg.current / Math.max(1, msg.total)) * 60));
      setProgress(true, msg.step, pct);
      break;
    }
    case "SCREEN_EXPORT_DATA": {
      void handleScreenExportData(msg.frames, msg.request);
      break;
    }
    case "PRINT_EXPORT_DATA": {
      void handlePrintExportData(msg.frames, msg.request);
      break;
    }
    case "QUOTA_EXCEEDED": {
      quota = msg.quota;
      renderQuota();
      setProgress(false);
      setBusy(false);
      showToast(
        "info",
        `Monthly free ${msg.mode === "print" ? "CMYK Print" : "Screen PDF"} limit reached. Unlock Pro for unlimited exports!`
      );
      proDialog.showModal();
      break;
    }
    case "TOAST": {
      if (msg.level === "error") {
        setProgress(false);
        setBusy(false);
      }
      showToast(msg.level, msg.message);
      break;
    }
  }
};

// Boot
send({ type: "INIT" });
