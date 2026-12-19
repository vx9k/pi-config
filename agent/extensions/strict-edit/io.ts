// io.ts — local filesystem I/O for strict edit, with atomic writes.
//
// The temp file lives in the destination directory so rename() is atomic on
// POSIX. The original mode is applied to the temp file before the rename, so a
// file keeps its executable bits. A BOM is preserved by the caller.

import { access, chmod, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import type { EditToolIo } from "../shared/edit-hooks.ts";

export const defaultEditIo: EditToolIo = {
  async access(path) {
    await access(path, constants.R_OK | constants.W_OK);
  },
  async read(path) {
    return await readFile(path);
  },
  async stat(path) {
    const info = await stat(path);
    return { mode: info.mode & 0o777, size: info.size };
  },
  async writeAtomic(path, content, mode) {
    const temp = join(dirname(path), `.${process.pid}-${Math.random().toString(16).slice(2)}.pi-edit.tmp`);
    try {
      await writeFile(temp, content, { encoding: "utf8", mode });
      await chmod(temp, mode);
      await rename(temp, path);
    } catch (err) {
      await unlink(temp).catch(() => undefined);
      throw err;
    }
  },
};
