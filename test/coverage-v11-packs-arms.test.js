// Coverage for the remaining untaken branch of src/packs/load.js at this commit.
//
// readPack is the caller: it reads the pack declaration after the package identity, so a
// declaration read that fails with no errno must be reported as unreadable, not as a parse error.
//
// Arm covered here, by file and line at the commit this file was written against:
//   load.js:268   readText's `err.code || "read error"` operand

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { FIXTURE_PACK_DIR } from "./helpers/fixture-pack.js";
import { readPack } from "../src/packs/load.js";
import { EXIT } from "../src/errors.js";

function withBuiltinMock(t, module, name, impl, fn) {
  const real = module[name];
  t.mock.method(module, name, (...args) => impl(real, ...args));
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test("a pack text that fails to read without an errno says read error", (t) => {
  // load.js:268. Only the declaration read is answered by the mock; realpathSync, the existsSync
  // check and the package.json read run for real.
  const declaration = join(FIXTURE_PACK_DIR, "vbcdx-pack.json");
  const err = withBuiltinMock(t, fs, "readFileSync", (real, p, ...rest) => {
    if (String(p) === declaration) throw new Error("the disk went away");
    return real(p, ...rest);
  }, () => {
    try {
      readPack(FIXTURE_PACK_DIR);
    } catch (e) {
      return e;
    }
    assert.fail("expected the pack read to refuse");
  });

  assert.equal(err.name, "InstallerError");
  assert.equal(err.code, EXIT.CONFIG);
  assert.match(err.message, /vbcdx-pack\.json is missing or unreadable \(read error\)\./);
  assert.doesNotMatch(err.message, /Unexpected end|JSON/);
});
