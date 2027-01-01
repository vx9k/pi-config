import { statSync } from "node:fs";

import {
  Image,
  deleteKittyImage,
  getCapabilities,
  getImageDimensions,
  imageFallback,
  truncateToWidth,
  type ImageDimensions,
} from "@earendil-works/pi-tui";

import { isPreviewableImage, readImagePreview } from "./image-preview.ts";

/** Minimal theme surface needed here; pretty's `Theme` satisfies it. */
export interface ThumbnailTheme {
  dim: (text: string) => string;
}

export interface Thumbnail {
  lines: string[];
  info: string;
}

interface CacheEntry extends Thumbnail {
  mtimeMs: number;
  size: number;
  width: number;
  drawable: boolean;
}

const cache = new Map<string, CacheEntry>();
/** Kitty image ids this extension placed, so teardown deletes only ours. */
const ownedIds = new Set<number>();

/** Only `image/*` types reach this module, so the prefix is fixed. */
function shortMime(mimeType: string): string {
  return mimeType.slice("image/".length);
}

function describe(dimensions: ImageDimensions | undefined, mimeType: string): string {
  const kind = shortMime(mimeType);
  if (dimensions === undefined) return kind;
  return `${kind} · ${String(dimensions.widthPx)}×${String(dimensions.heightPx)}`;
}

/**
 * Whether this extension may place a graphics sequence at all.
 *
 * `pi-tui` decides which protocol the terminal speaks; the VT feature set owns
 * the user's per-feature override, so an explicit `kittyGraphics: false` must
 * win over a capable terminal.
 */
function drawable(vtGraphics: boolean | undefined): boolean {
  if (vtGraphics === false) return false;
  return getCapabilities().images !== null;
}

function fingerprint(filePath: string): { mtimeMs: number; size: number } | undefined {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return undefined;
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return undefined;
  }
}

/**
 * Build (or reuse) a thumbnail for an image path.
 *
 * Returns `undefined` when the path is not a previewable image, so the caller
 * keeps its normal text preview. Everything that can fail - a missing file, an
 * oversized file, a terminal without graphics - resolves to text lines instead
 * of an error, because the sidebar must never break on a preview.
 *
 * `stat` is the only per-render filesystem call: the payload is cached and
 * invalidated by mtime+size, so a repainting sidebar does not re-read the file.
 */
export function renderImageThumbnail(
  filePath: string,
  width: number,
  theme: ThumbnailTheme,
  vtGraphics: boolean | undefined,
  maxRows: number,
): Thumbnail | undefined {
  if (filePath === "" || !isPreviewableImage(filePath)) return undefined;
  const draw = drawable(vtGraphics);
  const stamp = fingerprint(filePath);
  const cached = cache.get(filePath);
  if (
    stamp !== undefined &&
    cached?.mtimeMs === stamp.mtimeMs &&
    cached.size === stamp.size &&
    cached.width === width &&
    cached.drawable === draw
  ) {
    return cached;
  }

  const read = readImagePreview(filePath);
  if (!read.ok) {
    const entry: CacheEntry = {
      lines: [truncateToWidth(theme.dim(`image: ${read.message}`), width, "…", true)],
      info: "image",
      mtimeMs: stamp?.mtimeMs ?? 0,
      size: stamp?.size ?? 0,
      width,
      drawable: draw,
    };
    cache.set(filePath, entry);
    return entry;
  }

  const dimensions = getImageDimensions(read.data.base64, read.data.mimeType) ?? undefined;
  if (!draw) {
    // No graphics: pi-tui's fallback is a path line, clickable where OSC 8 works.
    const fallback = imageFallback(read.data.mimeType, dimensions, filePath);
    const entry: CacheEntry = {
      lines: fallback.split("\n").map((line) => truncateToWidth(theme.dim(line), width, "…", true)),
      info: describe(dimensions, read.data.mimeType),
      mtimeMs: stamp?.mtimeMs ?? 0,
      size: stamp?.size ?? 0,
      width,
      drawable: draw,
    };
    cache.set(filePath, entry);
    return entry;
  }

  const component = new Image(
    read.data.base64,
    read.data.mimeType,
    { fallbackColor: theme.dim },
    {
      maxWidthCells: Math.max(1, width),
      maxHeightCells: Math.max(1, maxRows),
      filename: filePath,
    },
  );
  const lines = [...component.render(width)];
  const imageId = component.getImageId();
  if (imageId !== undefined) ownedIds.add(imageId);

  const entry: CacheEntry = {
    lines,
    info: describe(dimensions, read.data.mimeType),
    mtimeMs: stamp?.mtimeMs ?? 0,
    size: stamp?.size ?? 0,
    width,
    drawable: draw,
  };
  cache.set(filePath, entry);
  return entry;
}

/**
 * Delete the placements this extension made and drop the cache.
 *
 * Only our own ids are deleted: `deleteAllKittyPlacements()` would also remove
 * the images pi rendered in the conversation.
 */
export function disposeImageThumbnails(): void {
  for (const id of ownedIds) {
    try {
      deleteKittyImage(id);
    } catch {
      // A terminal that is already gone cannot be cleaned up.
    }
  }
  ownedIds.clear();
  cache.clear();
}
