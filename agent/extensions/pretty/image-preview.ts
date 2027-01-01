import { readFileSync, statSync } from "node:fs";

/** Extensions pi-tui can probe for dimensions, and that the graphics protocols accept. */
const IMAGE_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

/** A thumbnail is not worth reading a larger file into memory for. */
export const DEFAULT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

export type ImagePreviewFailure = "unsupported" | "missing" | "too-large" | "unreadable";

export interface ImagePreviewData {
  base64: string;
  mimeType: string;
  filename: string;
  bytes: number;
}

export type ImagePreviewResult =
  | { ok: true; data: ImagePreviewData }
  | { ok: false; reason: ImagePreviewFailure; message: string };

/**
 * The MIME type for a path, or `undefined` when it is not a previewable image.
 *
 * Deliberately a closed list: a format pi-tui cannot measure would be placed at
 * a guessed size, and formats without a probe (bmp, svg, avif, tiff) are skipped
 * rather than shown wrong.
 */
export function imageMimeType(filePath: string): string | undefined {
  const cleaned = filePath.trim().replace(/\\/gu, "/");
  const base = cleaned.slice(cleaned.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return IMAGE_MIME[base.slice(dot + 1)];
}

export function isPreviewableImage(filePath: string): boolean {
  return imageMimeType(filePath) !== undefined;
}

function failure(reason: ImagePreviewFailure, message: string): ImagePreviewResult {
  return { ok: false, reason, message };
}

/**
 * Read an image for a thumbnail.
 *
 * Every failure is a named reason rather than an exception, because the caller
 * always has a text fallback: a preview must never break the sidebar, and a
 * missing or oversized file should read as information, not as an error.
 */
export function readImagePreview(filePath: string, options: { maxBytes?: number } = {}): ImagePreviewResult {
  const mimeType = imageMimeType(filePath);
  if (mimeType === undefined) return failure("unsupported", "not a previewable image");

  const maxBytes = options.maxBytes ?? DEFAULT_IMAGE_MAX_BYTES;
  let size: number;
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return failure("missing", "not a file");
    size = info.size;
  } catch {
    return failure("missing", "file is not readable");
  }

  if (size === 0) return failure("unreadable", "file is empty");
  if (size > maxBytes) {
    const megabytes = (maxBytes / (1024 * 1024)).toFixed(0);
    return failure("too-large", `larger than ${megabytes} MiB`);
  }

  try {
    const buffer = readFileSync(filePath);
    return {
      ok: true,
      data: {
        base64: buffer.toString("base64"),
        mimeType,
        filename: filePath,
        bytes: buffer.byteLength,
      },
    };
  } catch {
    return failure("unreadable", "file could not be read");
  }
}
