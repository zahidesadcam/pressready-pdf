export type PluginTab = "preflight" | "compress" | "print";

export interface FrameInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  widthMm: number;
  heightMm: number;
}

export type PreflightSeverity = "error" | "warning" | "info";

export interface PreflightIssue {
  id: string;
  frameId: string;
  frameName: string;
  nodeId: string;
  nodeName: string;
  severity: PreflightSeverity;
  code:
    | "LOW_DPI"
    | "SAFE_MARGIN"
    | "TINY_TEXT"
    | "HAIRLINE_STROKE"
    | "TRANSPARENCY"
    | "EMPTY_FRAME";
  title: string;
  detail: string;
}

export interface QuotaStatus {
  monthKey: string;
  screenUsed: number;
  screenLimit: number;
  printUsed: number;
  printLimit: number;
  isPro: boolean;
  licensePreview?: string;
}

export interface PrintPreset {
  id: string;
  label: string;
  widthMm: number;
  heightMm: number;
  defaultBleedMm: number;
}

export const PRINT_PRESETS: PrintPreset[] = [
  { id: "a4", label: "A4 (210 × 297 mm)", widthMm: 210, heightMm: 297, defaultBleedMm: 3 },
  { id: "a5", label: "A5 (148 × 210 mm)", widthMm: 148, heightMm: 210, defaultBleedMm: 3 },
  { id: "letter", label: "US Letter (215.9 × 279.4 mm)", widthMm: 215.9, heightMm: 279.4, defaultBleedMm: 3.175 },
  { id: "biz-eu", label: "Business Card EU (85 × 55 mm)", widthMm: 85, heightMm: 55, defaultBleedMm: 3 },
  { id: "biz-us", label: "Business Card US (88.9 × 50.8 mm)", widthMm: 88.9, heightMm: 50.8, defaultBleedMm: 3.175 },
  { id: "a3", label: "Poster A3 (297 × 420 mm)", widthMm: 297, heightMm: 420, defaultBleedMm: 3 },
];

export interface ScreenExportRequest {
  frameIds: string[];
  scale: 1 | 1.5 | 2;
  quality: number; // 0.5 .. 0.95
  title: string;
  author: string;
}

export interface PrintExportRequest {
  frameIds: string[];
  dpi: 150 | 300;
  bleedMm: number;
  cropMarks: boolean;
  pageSlug: boolean;
  preservePureBlack: boolean;
  title: string;
}

export interface ExportedFramePayload {
  id: string;
  name: string;
  widthPt: number;
  heightPt: number;
  pngBytes: Uint8Array;
}

export type UiToPluginMessage =
  | { type: "INIT" }
  | { type: "REFRESH_SELECTION" }
  | { type: "RUN_PREFLIGHT"; bleedMm: number; safeMarginMm: number; targetDpi: number }
  | { type: "FOCUS_NODE"; nodeId: string }
  | { type: "CREATE_PRINT_FRAME"; presetId: string; bleedMm: number }
  | { type: "REQUEST_SCREEN_EXPORT"; payload: ScreenExportRequest }
  | { type: "REQUEST_PRINT_EXPORT"; payload: PrintExportRequest }
  | { type: "RECORD_EXPORT_DONE"; mode: "screen" | "print" }
  | { type: "ACTIVATE_LICENSE"; key: string }
  | { type: "CLEAR_LICENSE" };

export type PluginToUiMessage =
  | {
      type: "STATE_UPDATE";
      frames: FrameInfo[];
      quota: QuotaStatus;
      documentName: string;
    }
  | {
      type: "PREFLIGHT_RESULT";
      issues: PreflightIssue[];
      scannedFrames: number;
      scannedNodes: number;
    }
  | {
      type: "EXPORT_PROGRESS";
      step: string;
      current: number;
      total: number;
    }
  | {
      type: "SCREEN_EXPORT_DATA";
      frames: ExportedFramePayload[];
      request: ScreenExportRequest;
    }
  | {
      type: "PRINT_EXPORT_DATA";
      frames: ExportedFramePayload[];
      request: PrintExportRequest;
    }
  | {
      type: "QUOTA_EXCEEDED";
      mode: "screen" | "print";
      quota: QuotaStatus;
    }
  | {
      type: "TOAST";
      level: "info" | "success" | "error";
      message: string;
    };
