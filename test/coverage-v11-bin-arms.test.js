// Coverage for the remaining untaken branch of bin/vbcdx.js at this commit: the exit code a service
// command gets when the throw that escapes it is not an InstallerError (index.js's catch maps
// e.code; this one maps to EXIT.FILESYSTEM, exit 4 — the code the help documents for a filesystem
// failure).
//
// The arm is reached by running the real entrypoint in this process, with the host answers the
// failure needs. That matters for the measurement: a child started from a copy of the checkout
// reports its ranges under paths the coverage tool drops (scripts/coverage.mjs measuredPath), so
// only a process that loaded this bin/vbcdx.js takes the arm for the file that ships. The entry
// reads process.argv once at module load, so the argv is set before the import.
//
// Arm covered here:
//   bin/vbcdx.js:285   `e instanceof InstallerError ? e.code : EXIT.FILESYSTEM`
//
// The failure is a real syscall: root's home comes from the passwd entry (src/service/index.js:23),
// and here that entry names a regular file, so the first state read is ENOTDIR. No module internals
// are patched: only the two host answers (getuid, userInfo) and process.exit.

import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers/temp-dir.js";

test("a plain throw out of a service command exits 4, the documented filesystem code", async (t) => {
  const home = tempDir("vbcdx-cov-v11-bin-");
  const homeFile = join(home, "not-a-home");
  writeFileSync(homeFile, "");

  const argv = process.argv;
  process.argv = [process.execPath, "vbcdx", "install", "service", "sidecar"];
  let stderr = "";
  try {
    t.mock.method(os, "userInfo", () => ({ homedir: homeFile }));
    t.mock.method(process, "getuid", () => 0);
    t.mock.method(process, "geteuid", () => 0);
    t.mock.method(process.stderr, "write", (chunk) => { stderr += String(chunk); return true; });
    t.mock.method(process.stdout, "write", () => true);
    syncBuiltinESMExports();

    const exited = new Promise((resolve) => { t.mock.method(process, "exit", (code) => resolve(code)); });
    await import("../bin/vbcdx.js");
    const code = await exited;

    assert.equal(code, 4, `expected the filesystem code, got ${code}: ${stderr}`);
    assert.match(stderr, /^error: ENOTDIR: not a directory, /);
    assert.equal(stderr.includes("fatal:"), false, "this is a reported failure, not a crash");
  } finally {
    process.argv = argv;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
