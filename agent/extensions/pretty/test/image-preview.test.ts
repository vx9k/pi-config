import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ImagePreviewData, ImagePreviewFailure, ImagePreviewResult } from "../image-preview.ts";
import { DEFAULT_IMAGE_MAX_BYTES, imageMimeType, isPreviewableImage, readImagePreview } from "../image-preview.ts";

// A 1x1 PNG is the smallest thing that is actually an image.
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==";

/** node:assert narrows the union, so unwrap explicitly instead of asserting then branching. */
function expectOk(result: ImagePreviewResult): ImagePreviewData {
  if (!result.ok) throw new Error("expected success, got " + result.reason);
  return result.data;
}

function expectFailure(result: ImagePreviewResult): { reason: ImagePreviewFailure; message: string } {
  if (result.ok) throw new Error("expected a failure, got data for " + result.data.filename);
  return { reason: result.reason, message: result.message };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pretty-image-"));
}

test("every supported extension maps to its MIME type", () => {
  assert.equal(imageMimeType("shot.png"), "image/png");
  assert.equal(imageMimeType("shot.jpg"), "image/jpeg");
  assert.equal(imageMimeType("shot.jpeg"), "image/jpeg");
  assert.equal(imageMimeType("anim.gif"), "image/gif");
  assert.equal(imageMimeType("modern.webp"), "image/webp");
});

test("extension matching is case-insensitive and path-aware", () => {
  assert.equal(imageMimeType("SHOT.PNG"), "image/png");
  assert.equal(imageMimeType("/home/x/My.Photos/shot.PnG"), "image/png");
  assert.equal(imageMimeType("C:\\Users\\x\\shot.jpeg"), "image/jpeg");
});

test("non-images are not previewable", () => {
  for (const path of ["main.ts", "README.md", "archive.tar.gz", "noext", "", ".env", "dir.d/file"]) {
    assert.equal(imageMimeType(path), undefined, `expected ${JSON.stringify(path)} to be unsupported`);
    assert.equal(isPreviewableImage(path), false);
  }
});

test("formats pi-tui cannot measure are skipped rather than guessed", () => {
  for (const path of ["icon.svg", "photo.bmp", "next.avif", "scan.tiff", "dot.png.txt"]) {
    assert.equal(imageMimeType(path), undefined);
  }
});

test("a real image is read and base64 encoded", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "dot.png");
    writeFileSync(path, Buffer.from(PNG_1X1_BASE64, "base64"));
    const data = expectOk(readImagePreview(path));
    assert.equal(data.mimeType, "image/png");
    assert.equal(data.filename, path);
    assert.equal(data.base64, PNG_1X1_BASE64, "the payload round-trips byte for byte");
    assert.equal(Buffer.from(data.base64, "base64").byteLength, data.bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing file is a named reason, not an exception", () => {
  const failure = expectFailure(readImagePreview("/definitely/not/here/shot.png"));
  assert.equal(failure.reason, "missing");
  assert.ok(failure.message.length > 0);
});

test("an unsupported path never touches the filesystem", () => {
  assert.equal(expectFailure(readImagePreview("/definitely/not/here/main.ts")).reason, "unsupported");
});

test("a directory is rejected instead of read", () => {
  const dir = tempDir();
  try {
    // Named like an image so the extension check passes and stat has to decide.
    const path = join(dir, "shot.png");
    mkdirSync(path);
    assert.equal(expectFailure(readImagePreview(path, { maxBytes: DEFAULT_IMAGE_MAX_BYTES })).reason, "missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an oversized file is refused with the limit in the message", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "huge.png");
    writeFileSync(path, Buffer.alloc(64));
    const failure = expectFailure(readImagePreview(path, { maxBytes: 16 }));
    assert.equal(failure.reason, "too-large");
    assert.match(failure.message, /MiB/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty file is not shown as an image", () => {
  const dir = tempDir();
  try {
    const path = join(dir, "empty.png");
    writeFileSync(path, Buffer.alloc(0));
    assert.equal(expectFailure(readImagePreview(path)).reason, "unreadable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the default cap is a sane thumbnail bound", () => {
  assert.equal(DEFAULT_IMAGE_MAX_BYTES, 8 * 1024 * 1024);
});
