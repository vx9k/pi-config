import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appFileName, appSummary, saveAppFiles } from "../apps.ts";

test("app file names are deterministic and traversal-safe", () => {
  const name = appFileName("my server/../x", "ui://widget/../../evil.html", "text/html");
  assert.match(name, /^my_server_\.\._x-[a-f0-9]{12}\.html$/);
  assert.equal(
    appFileName("srv", "ui://widget/index.html", "text/html"),
    appFileName("srv", "ui://widget/index.html", "text/html"),
  );
  assert.match(appFileName("srv", "ui://a/style.css", "text/css"), /\.css$/);
  assert.match(appFileName("srv", "ui://a/app.js", "application/javascript"), /\.js$/);
  assert.match(appFileName("srv", "ui://a/unknown", undefined), /\.txt$/);
});

test("app files are written with 0600 permissions and exact content", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-mcp-apps-"));
  try {
    const files = await saveAppFiles(dir, "srv", [
      { uri: "ui://widget/index.html", mimeType: "text/html;profile=mcp-app", text: "<h1>hi</h1>" },
      {
        uri: "ui://widget/logo.png",
        mimeType: "image/png",
        blob: Buffer.from("PNGDATA").toString("base64"),
      },
    ]);
    assert.equal(files.length, 2);
    const [html, png] = files;
    assert.ok(html);
    assert.ok(png);
    assert.equal(html.mimeType, "text/html;profile=mcp-app");
    assert.equal(await readFile(html.path, "utf8"), "<h1>hi</h1>");
    assert.equal(await readFile(png.path, "utf8"), "PNGDATA");
    for (const file of files) {
      assert.equal((await stat(file.path)).mode & 0o777, 0o600);
      assert.equal(file.path.startsWith(dir), true);
    }
    const summary = appSummary("srv", files, false);
    assert.match(summary, /saved to disk/);
    assert.match(summary, /nothing was executed/);
    assert.match(appSummary("srv", files, true), /opened in the host browser/);
    assert.match(appSummary("srv", [], false), /no content/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
