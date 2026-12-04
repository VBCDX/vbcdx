// Coverage for the remaining untaken branches of src/fs/safe-writer.js and src/fs/hermes-config.js
// at this commit.
//
// The two safe-writer arms are the "no /proc" sides of the lock token: where /proc is absent or
// unreadable, a lock carries the bare pid, and a stat line too short to hold the start-time field
// has no start time (never `undefined`). Both are driven through the exported callers the
// installer uses (procStart, acquireLocks), with node:fs mocked so the read fails where /proc
// itself would (the seam test/coverage-v10-sources-arms.test.js uses), not by mocking the module.
//
// Arms covered here, by file and line at the commit this file was written against:
//   safe-writer.js:320   procStart's `|| null`: a stat with no field 22 has no start time
//   safe-writer.js:405   ownToken's `: pid + "\n"`: without a start time the lock is the bare pid
//   hermes-config.js:86  the comparator's `: 0`: a duplicated owned-path pair compares equal
//                        (reachable only with a manifest whose owned_paths repeats a path; see
//                        test/coverage-v8-fs-arms.test.js, which recorded it as unpinnable by
//                        mutation — equal keys are byte-identical entries)

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tempDir } from "./helpers/temp-dir.js";
import { acquireLocks, procStart } from "../src/fs/safe-writer.js";
import { ownedDigest } from "../src/fs/hermes-config.js";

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

describe("src/fs/safe-writer.js lock token", () => {
  test("a proc stat too short to hold field 22 has no start time", (t) => {
    // safe-writer.js:320. /proc/<pid>/stat field 2 is the command in parentheses; the fields after
    // it are plain. A line with none of them (a truncated or foreign /proc) must give null, which
    // is what a lock written without a start time is read as.
    const short = withBuiltinMock(t, fs, "readFileSync", (real, p, ...rest) =>
      String(p) === "/proc/1/stat" ? "1 (vbcdx) S" : real(p, ...rest), () => procStart(1));
    assert.equal(short, null, "no field 22 is null, not undefined");
    assert.strictEqual(short, null);

    // A well-formed line still yields its last token (field 22 is the 20th after the command).
    const tail = Array.from({ length: 21 }, (_, i) => `f${i}`);
    const full = withBuiltinMock(t, fs, "readFileSync", (real, p, ...rest) =>
      String(p) === "/proc/1/stat" ? `1 (vbcdx) ${tail.join(" ")}` : real(p, ...rest), () => procStart(1));
    assert.equal(full, "f19");
  });

  test("a lock takes the bare pid when there is no proc start time", (t) => {
    // safe-writer.js:405. With an empty /proc/<pid>/stat the token is "<pid>\n", and release()
    // removes the lock only while it still carries that token.
    const dir = tempDir("vbcdx-cov-v11-lock-");
    const p = join(dir, "state.json");
    withBuiltinMock(t, fs, "readFileSync", (real, path, ...rest) =>
      String(path) === `/proc/${process.pid}/stat` ? "" : real(path, ...rest), () => {
      const release = acquireLocks([p]);
      try {
        assert.equal(readFileSync(`${p}.lock`, "utf8"), `${process.pid}\n`);
      } finally {
        release();
      }
      assert.equal(existsSync(`${p}.lock`), false);
    });
  });
});

describe("src/fs/hermes-config.js owned digest", () => {
  test("a duplicated owned-path pair digests deterministically", () => {
    // hermes-config.js:86. The comparator is reached with two equal keys only when a manifest's
    // owned_paths repeats a path; the two entries are byte-identical, so the order it returns
    // cannot change the digest — this pins the digest those two entries produce.
    const entries = [["a", "1"], ["a", "1"]];
    const expected = createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    assert.equal(ownedDigest({ a: 1 }, [["a"], ["a"]]), expected);
    assert.notEqual(ownedDigest({ a: 1 }, [["a"]]), expected, "both copies are digested, not deduplicated");
  });
});
