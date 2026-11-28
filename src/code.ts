import {
  PRINT_PRESETS,
  type ExportedFramePayload,
  type FrameInfo,
  type PluginToUiMessage,
  type PreflightIssue,
  type QuotaStatus,
  type UiToPluginMessage,
} from "./types";

const PT_PER_MM = 72 / 25.4;
const MM_PER_PT = 25.4 / 72;

const FREE_SCREEN_MONTHLY_LIMIT = 5;
const FREE_PRINT_MONTHLY_LIMIT = 1;
const STORAGE_QUOTA_KEY = "pressready_quota_v1";
const STORAGE_LICENSE_KEY = "pressready_license_v1";

interface StoredQuota {
  monthKey: string;
  screenUsed: number;
  printUsed: number;
}

function getCurrentMonthKey(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function post(msg: PluginToUiMessage): void {
  figma.ui.postMessage(msg);
}

function isExportableFrame(node: SceneNode): node is FrameNode | ComponentNode | InstanceNode | SectionNode {
  return (
    node.visible &&
    (node.type === "FRAME" ||
      node.type === "COMPONENT" ||
      node.type === "INSTANCE" ||
      node.type === "SECTION") &&
    node.width > 0 &&
    node.height > 0
  );
}

function collectCandidateFrames(): Array<FrameNode | ComponentNode | InstanceNode | SectionNode> {
  const selected = figma.currentPage.selection.filter(isExportableFrame);
  const source =
    selected.length > 0
      ? selected
      : figma.currentPage.children.filter(isExportableFrame);

  // Natural reading order: top-to-bottom rows (grouped within 40px), then left-to-right
  return [...source].sort((a, b) => {
    const rowDiff = Math.abs(a.y - b.y);
    if (rowDiff > 40) return a.y - b.y;
    return a.x - b.x;
  });
}

function toFrameInfo(node: FrameNode | ComponentNode | InstanceNode | SectionNode): FrameInfo {
  return {
    id: node.id,
    name: node.name,
    width: Math.round(node.width),
    height: Math.round(node.height),
    widthMm: Number((node.width * MM_PER_PT).toFixed(1)),
    heightMm: Number((node.height * MM_PER_PT).toFixed(1)),
  };
}

async function getQuotaStatus(): Promise<QuotaStatus> {
  const monthKey = getCurrentMonthKey();
  const rawQuota = (await figma.clientStorage.getAsync(STORAGE_QUOTA_KEY)) as StoredQuota | undefined;
  const rawLicense = (await figma.clientStorage.getAsync(STORAGE_LICENSE_KEY)) as string | undefined;

  const current: StoredQuota =
    rawQuota && rawQuota.monthKey === monthKey
      ? rawQuota
      : { monthKey, screenUsed: 0, printUsed: 0 };

  const license = typeof rawLicense === "string" && rawLicense.trim().length >= 8 ? rawLicense.trim() : undefined;

  return {
    monthKey,
    screenUsed: current.screenUsed,
    screenLimit: FREE_SCREEN_MONTHLY_LIMIT,
    printUsed: current.printUsed,
    printLimit: FREE_PRINT_MONTHLY_LIMIT,
    isPro: Boolean(license),
    licensePreview: license ? `${license.slice(0, 6)}••••${license.slice(-4)}` : undefined,
  };
}

async function incrementQuota(mode: "screen" | "print"): Promise<QuotaStatus> {
  const status = await getQuotaStatus();
  const next: StoredQuota = {
    monthKey: status.monthKey,
    screenUsed: status.screenUsed + (mode === "screen" ? 1 : 0),
    printUsed: status.printUsed + (mode === "print" ? 1 : 0),
  };
  await figma.clientStorage.setAsync(STORAGE_QUOTA_KEY, next);
  return getQuotaStatus();
}

async function pushState(): Promise<void> {
  const frames = collectCandidateFrames().map(toFrameInfo);
  const quota = await getQuotaStatus();
  post({
    type: "STATE_UPDATE",
    frames,
    quota,
    documentName: figma.root.name || "Untitled",
  });
}

function walkDescendants(node: SceneNode, visitor: (child: SceneNode) => void): void {
  visitor(node);
  if ("children" in node) {
    for (const child of node.children) {
      if (child.visible) {
        walkDescendants(child, visitor);
      }
    }
  }
}

async function runPreflightScan(
  bleedMm: number,
  safeMarginMm: number,
  targetDpi: number
): Promise<void> {
  const frames = collectCandidateFrames();
  const issues: PreflightIssue[] = [];
  let scannedNodes = 0;

  const bleedPt = Math.max(0, bleedMm) * PT_PER_MM;
  const safePt = Math.max(0, safeMarginMm) * PT_PER_MM;
  const minInsetFromOuterPt = bleedPt + safePt;

  for (const frame of frames) {
    const frameBounds = frame.absoluteBoundingBox;
    const visibleChildren = "children" in frame ? frame.children.filter((c) => c.visible) : [];
    if (visibleChildren.length === 0) {
      issues.push({
        id: `${frame.id}:empty`,
        frameId: frame.id,
        frameName: frame.name,
        nodeId: frame.id,
        nodeName: frame.name,
        severity: "warning",
        code: "EMPTY_FRAME",
        title: "Empty frame",
        detail: "This frame has no visible layers and will export as a blank page.",
      });
      continue;
    }

    const nodesToCheck: SceneNode[] = [];
    walkDescendants(frame, (n) => {
      if (n.id !== frame.id) nodesToCheck.push(n);
    });
    scannedNodes += nodesToCheck.length;

    for (const node of nodesToCheck) {
      // 1. Raster image effective DPI check
      if ("fills" in node && Array.isArray(node.fills)) {
        for (const paint of node.fills) {
          if (paint.visible !== false && paint.type === "IMAGE" && paint.imageHash) {
            const img = figma.getImageByHash(paint.imageHash);
            if (img && node.width > 0 && node.height > 0) {
              try {
                const { width: pxW, height: pxH } = await img.getSizeAsync();
                const widthInches = node.width / 72;
                const heightInches = node.height / 72;
                const effDpi = Math.round(Math.min(pxW / widthInches, pxH / heightInches));
                if (effDpi < targetDpi) {
                  issues.push({
                    id: `${node.id}:dpi:${paint.imageHash}`,
                    frameId: frame.id,
                    frameName: frame.name,
                    nodeId: node.id,
                    nodeName: node.name,
                    severity: effDpi < 150 ? "error" : "warning",
                    code: "LOW_DPI",
                    title: `Low image resolution (${effDpi} DPI)`,
                    detail: `Source is ${pxW}×${pxH}px placed at ${Math.round(node.width * MM_PER_PT)}×${Math.round(node.height * MM_PER_PT)}mm. Recommended >= ${targetDpi} DPI for sharp print.`,
                  });
                }
              } catch {
                // Skip unreadable image handles gracefully
              }
            }
          }
        }
      }

      // 2. Text safe-margin & tiny font size check
      if (node.type === "TEXT") {
        if (typeof node.fontSize === "number" && node.fontSize < 6) {
          issues.push({
            id: `${node.id}:tinytext`,
            frameId: frame.id,
            frameName: frame.name,
            nodeId: node.id,
            nodeName: node.name,
            severity: "warning",
            code: "TINY_TEXT",
            title: `Very small print text (${node.fontSize.toFixed(1)} pt)`,
            detail: "Text below 6 pt can become illegible after CMYK offset screening.",
          });
        }

        const nb = node.absoluteBoundingBox;
        if (frameBounds && nb && minInsetFromOuterPt > 0) {
          const leftDist = nb.x - frameBounds.x;
          const topDist = nb.y - frameBounds.y;
          const rightDist = frameBounds.x + frameBounds.width - (nb.x + nb.width);
          const bottomDist = frameBounds.y + frameBounds.height - (nb.y + nb.height);
          const minDist = Math.min(leftDist, topDist, rightDist, bottomDist);
          if (minDist < minInsetFromOuterPt - 0.5) {
            const actualMm = Math.max(0, (minDist - bleedPt) * MM_PER_PT).toFixed(1);
            issues.push({
              id: `${node.id}:safemargin`,
              frameId: frame.id,
              frameName: frame.name,
              nodeId: node.id,
              nodeName: node.name,
              severity: minDist < bleedPt ? "error" : "warning",
              code: "SAFE_MARGIN",
              title: "Text too close to trim edge",
              detail: `Only ~${actualMm}mm from cut line (safe margin is ${safeMarginMm}mm). Risk of clipping during guillotine trim.`,
            });
          }
        }
      }

      // 3. Hairline stroke check (< 0.25 pt)
      if (
        "strokes" in node &&
        Array.isArray(node.strokes) &&
        node.strokes.some((s) => s.visible !== false) &&
        "strokeWeight" in node &&
        typeof node.strokeWeight === "number" &&
        node.strokeWeight > 0 &&
        node.strokeWeight < 0.25
      ) {
        issues.push({
          id: `${node.id}:hairline`,
          frameId: frame.id,
          frameName: frame.name,
          nodeId: node.id,
          nodeName: node.name,
          severity: "info",
          code: "HAIRLINE_STROKE",
          title: `Hairline stroke (${node.strokeWeight.toFixed(2)} pt)`,
          detail: "Strokes thinner than 0.25 pt may disappear on offset presses.",
        });
      }
    }
  }

  // Sort errors first, then warnings, then info
  const rank = { error: 0, warning: 1, info: 2 };
  issues.sort((a, b) => rank[a.severity] - rank[b.severity]);

  post({
    type: "PREFLIGHT_RESULT",
    issues,
    scannedFrames: frames.length,
    scannedNodes,
  });
}

async function createPrintFrame(presetId: string, bleedMm: number): Promise<void> {
  const preset = PRINT_PRESETS.find((p) => p.id === presetId) ?? PRINT_PRESETS[0];
  const safeBleed = Math.max(0, Math.min(15, bleedMm));
  const totalWidthPt = (preset.widthMm + safeBleed * 2) * PT_PER_MM;
  const totalHeightPt = (preset.heightMm + safeBleed * 2) * PT_PER_MM;
  const bleedPt = safeBleed * PT_PER_MM;

  const frame = figma.createFrame();
  frame.name = `${preset.id.toUpperCase()} Print (${preset.widthMm}x${preset.heightMm}mm${safeBleed > 0 ? ` +${safeBleed}mm bleed` : ""})`;
  frame.resize(Number(totalWidthPt.toFixed(2)), Number(totalHeightPt.toFixed(2)));
  frame.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];

  // Add trim guides so the designer clearly sees bleed boundaries
  if (bleedPt > 0) {
    frame.guides = [
      { axis: "X", offset: Number(bleedPt.toFixed(2)) },
      { axis: "X", offset: Number((totalWidthPt - bleedPt).toFixed(2)) },
      { axis: "Y", offset: Number(bleedPt.toFixed(2)) },
      { axis: "Y", offset: Number((totalHeightPt - bleedPt).toFixed(2)) },
    ];
  }

  const center = figma.viewport.center;
  frame.x = Math.round(center.x - frame.width / 2);
  frame.y = Math.round(center.y - frame.height / 2);

  figma.currentPage.appendChild(frame);
  figma.currentPage.selection = [frame];
  figma.viewport.scrollAndZoomIntoView([frame]);

  await pushState();
  post({
    type: "TOAST",
    level: "success",
    message: `Created ${preset.label} frame with ${safeBleed}mm trim guides.`,
  });
}

async function exportFramesByIds(
  frameIds: string[],
  scale: number,
  stepLabel: string
): Promise<ExportedFramePayload[]> {
  const results: ExportedFramePayload[] = [];
  const total = frameIds.length;

  for (let i = 0; i < total; i++) {
    const id = frameIds[i];
    const node = await figma.getNodeByIdAsync(id);
    if (!node || !("exportAsync" in node) || !("width" in node) || !("height" in node)) {
      continue;
    }

    post({
      type: "EXPORT_PROGRESS",
      step: `${stepLabel} (${i + 1}/${total}): ${node.name}`,
      current: i + 1,
      total,
    });

    const pngBytes = await node.exportAsync({
      format: "PNG",
      constraint: { type: "SCALE", value: scale },
    });

    results.push({
      id: node.id,
      name: node.name,
      widthPt: node.width,
      heightPt: node.height,
      pngBytes,
    });
  }

  return results;
}

figma.showUI(__html__, {
  width: 390,
  height: 600,
  themeColors: true,
  title: "PressReady PDF — Compress & CMYK Print",
});

figma.on("selectionchange", () => {
  void pushState();
});

figma.on("currentpagechange", () => {
  void pushState();
});

figma.ui.onmessage = async (msg: UiToPluginMessage) => {
  try {
    switch (msg.type) {
      case "INIT":
      case "REFRESH_SELECTION": {
        await pushState();
        break;
      }
      case "RUN_PREFLIGHT": {
        await runPreflightScan(msg.bleedMm, msg.safeMarginMm, msg.targetDpi);
        break;
      }
      case "FOCUS_NODE": {
        const node = await figma.getNodeByIdAsync(msg.nodeId);
        if (node && "type" in node && node.type !== "DOCUMENT" && node.type !== "PAGE") {
          figma.currentPage.selection = [node as SceneNode];
          figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
        }
        break;
      }
      case "CREATE_PRINT_FRAME": {
        await createPrintFrame(msg.presetId, msg.bleedMm);
        break;
      }
      case "REQUEST_SCREEN_EXPORT": {
        const frames = await exportFramesByIds(
          msg.payload.frameIds,
          msg.payload.scale,
          "Rendering screen frames"
        );
        if (frames.length === 0) {
          post({ type: "TOAST", level: "error", message: "No valid frames found to export." });
          return;
        }
        post({ type: "SCREEN_EXPORT_DATA", frames, request: msg.payload });
        break;
      }
      case "REQUEST_PRINT_EXPORT": {
        // Figma base coordinate is 72 DPI -> 300 DPI = 4.1667x, 150 DPI = 2.0833x
        const scale = Number((msg.payload.dpi / 72).toFixed(4));
        const frames = await exportFramesByIds(
          msg.payload.frameIds,
          scale,
          `Rendering ${msg.payload.dpi} DPI print frames`
        );
        if (frames.length === 0) {
          post({ type: "TOAST", level: "error", message: "No valid frames found to export." });
          return;
        }
        post({ type: "PRINT_EXPORT_DATA", frames, request: msg.payload });
        break;
      }
      case "RECORD_EXPORT_DONE": {
        const quota = await incrementQuota(msg.mode);
        const frames = collectCandidateFrames().map(toFrameInfo);
        post({
          type: "STATE_UPDATE",
          frames,
          quota,
          documentName: figma.root.name || "Untitled",
        });
        break;
      }
      case "ACTIVATE_LICENSE": {
        const cleaned = msg.key.trim().toUpperCase();
        // Offline format validation for local beta keys (PRPDF-XXXX-XXXX-XXXX);
        // Polar.sh / Gumroad online verification will plug in cleanly here.
        if (!/^PRPDF-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(cleaned)) {
          post({
            type: "TOAST",
            level: "error",
            message: "Invalid key format. Expected PRPDF-XXXX-XXXX-XXXX.",
          });
          return;
        }
        await figma.clientStorage.setAsync(STORAGE_LICENSE_KEY, cleaned);
        await pushState();
        post({
          type: "TOAST",
          level: "success",
          message: "Pro license activated! Unlimited Screen & CMYK Print exports unlocked.",
        });
        break;
      }
      case "CLEAR_LICENSE": {
        await figma.clientStorage.deleteAsync(STORAGE_LICENSE_KEY);
        await pushState();
        post({ type: "TOAST", level: "info", message: "Switched back to Free plan." });
        break;
      }
    }
  } catch (err) {
    post({
      type: "TOAST",
      level: "error",
      message: err instanceof Error ? err.message : "Unexpected plugin error.",
    });
  }
};
