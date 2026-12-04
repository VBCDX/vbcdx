// Coverage for the remaining untaken branch arms of src/sources at this commit.
//
// Each case drives an exported caller the fetch path uses (treeDigest, loadSources, readLock,
// resolveRef, installDependencies) and asserts the visible result, so an arm that stops being
// taken, or starts behaving as the other side, fails here.
//
// Arms covered, by file and line at the commit this file was written against:
//   tree.js:19          the comparator's `? -1` arm: two entries whose enumeration order is
//                       already descending are still ordered by name, so the digest does not
//                       depend on the order the filesystem returns them in
//   config.js:115       a sources-file read that fails with no errno says "read error"
//   lock.js:33          a lock read that fails with no errno says "read error"
//   git.js:62           a spawn failure that carries an error but no error code is reported
//                       with that error's message
//   fetch.js:122        the same for the npm the dependency install runs
//
// TWO ARMS ARE NOT HERE, because no real input reaches them without a product change:
//   tree.js:19 `: 0`     the comparator's "equal names" arm needs two byte-identical names in
//                        one directory listing. A directory cannot hold two entries with the
//                        same name, and an array sort never compares an element with itself
//                        (checked every permutation of 1-5 distinct names: no comparator call
//                        returned 0). It is a defensive arm, unreachable from readdir.
//   config.js:52         an https:// URL with no host. The URL parser refuses one outright
//                        (`new URL("https://")` throws ERR_INVALID_URL), so the failure is
//                        taken by the earlier catch at config.js:47, which says the git must
//                        be an absolute https:// or file:// URL. Measured across the empty
//                        forms and their lookalikes (`https://`, `https:///`, `https:`,
//                        `https://?`, `https://#f`, `https://%00/`, ...): none parses to an
//                        https URL whose hostname is empty.
//
// The two spawn arms are supplied through node:child_process the way the read arms are
// supplied through node:fs: every failure a real spawn can produce carries a code — measured
// ENOENT, EACCES, ENOTDIR, ETIMEDOUT and ENOBUFS — so the `.code || .message` fallback is only
// reachable with a codeless error object. The real, code-carrying case is already pinned at
// test/coverage-v6-sources-git.test.js:35 (git) and test/coverage-v2v3-g2b.test.js:205 (npm).

import { test } from "node:test";
import assert from "node:assert/strict";
import cp from "node:child_process";
import { createHash } from "node:crypto";
import fs, { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tempDir } from "./helpers/temp-dir.js";
import { EXIT } from "../src/errors.js";
import { treeDigest } from "../src/sources/tree.js";
import { loadSources } from "../src/sources/config.js";
import { readLock } from "../src/sources/lock.js";
import { resolveRef } from "../src/sources/git.js";
import { installDependencies } from "../src/sources/fetch.js";

/** The error a call refuses with; a failure when it returns instead. */
function refusal(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected the call to refuse");
}

// Replace one export of a builtin module for the duration of `fn`, and re-link the named
// imports the modules under test hold (the same seam test/coverage-v9-install-arms.test.js
// uses for node:fs).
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

// ── tree.js ─────────────────────────────────────────────────────────────────

test("two trees whose entries enumerate in opposite orders digest the same", (t) => {
  // tree.js:19, the `? -1` arm. The order readdir returns is the filesystem's, so the
  // comparator must order it: here one directory is handed its names descending and the other
  // ascending, and the digests have to match.
  const root = tempDir("vbcdx-cov-v10-tree-");
  const descending = join(root, "descending");
  const ascending = join(root, "ascending");
  for (const dir of [descending, ascending]) {
    mkdirSync(dir);
    writeFileSync(join(dir, "a.txt"), "one\n");
    writeFileSync(join(dir, "b.txt"), "two\n");
  }

  const digest = withBuiltinMock(t, fs, "readdirSync", (real, p, ...rest) => {
    if (String(p) === descending) return ["b.txt", "a.txt"];
    if (String(p) === ascending) return ["a.txt", "b.txt"];
    return real(p, ...rest);
  }, () => [treeDigest(descending), treeDigest(ascending)]);

  assert.match(digest[0], /^sha256:[0-9a-f]{64}$/);
  assert.equal(digest[0], digest[1], "the digest covers the tree's content, not the order readdir returned it in");

  // The equality above is order-independence, which an INVERTED comparator also satisfies: a
  // descending sort is still a sort. Pinning the arm needs the digest's actual byte stream, so
  // this reconstructs the expected hash from the documented line format and checks the order is
  // ascending by name. Invert `byName` in tree.js and this assertion fails, which the equality
  // above cannot do.
  const line = (name, body) => `f\0${name}\0-\0${Buffer.byteLength(body)}\0${createHash("sha256").update(body).digest("hex")}\n`;
  const expected = `sha256:${createHash("sha256").update(line("a.txt", "one\n") + line("b.txt", "two\n")).digest("hex")}`;
  assert.equal(digest[1], expected, "entries are digested in ascending name order, not merely in some stable order");
});

// ── config.js ───────────────────────────────────────────────────────────────

test("a sources read that fails without an errno says 'read error'", (t) => {
  // config.js:115, the `|| "read error"` arm.
  const dir = tempDir("vbcdx-cov-v10-sources-");
  const absPath = join(dir, "vbcdx.sources.json");
  writeFileSync(absPath, "{}\n");

  const err = withBuiltinMock(t, fs, "readFileSync", (real, p, ...rest) => {
    if (String(p) === absPath) throw new Error("the disk went away");
    return real(p, ...rest);
  }, () => refusal(() => loadSources(absPath)));

  assert.equal(err.name, "InstallerError");
  assert.equal(err.code, EXIT.CONFIG);
  assert.equal(err.message, `Cannot read the sources file ${absPath} (read error).`);
});

// ── lock.js ─────────────────────────────────────────────────────────────────

test("a lock read that fails without an errno says 'read error'", (t) => {
  // lock.js:33, the same fallback at the lock's own read.
  const dir = tempDir("vbcdx-cov-v10-lock-");
  const absPath = join(dir, "vbcdx.lock.json");
  writeFileSync(absPath, "{}\n");

  const err = withBuiltinMock(t, fs, "readFileSync", (real, p, ...rest) => {
    if (String(p) === absPath) throw new Error("the disk went away");
    return real(p, ...rest);
  }, () => refusal(() => readLock(absPath)));

  assert.equal(err.name, "InstallerError");
  assert.equal(err.code, EXIT.CONFIG);
  assert.equal(err.message, `Cannot read the lock ${absPath} (read error); run vbcdx fetch first.`);
});

// ── git.js ──────────────────────────────────────────────────────────────────

test("a git spawn failure with no error code is reported with its message", (t) => {
  // git.js:62, the `|| res.error.message` arm. A spawn failure that carries no code has only
  // its message to name.
  const failing = { error: new Error("the spawn failed without an errno"), status: null, signal: null, stdout: "", stderr: "" };
  const err = withBuiltinMock(t, cp, "spawnSync", () => failing, () => refusal(() => resolveRef("https://git.example.org/acme/r.git", "main", { env: {}, label: "source r" })));

  assert.equal(err.name, "InstallerError");
  assert.equal(err.code, EXIT.CONFIG);
  assert.equal(err.message, "source r: git could not run (the spawn failed without an errno).");
});

// ── fetch.js ────────────────────────────────────────────────────────────────

test("an npm spawn failure with no error code is reported with its message", (t) => {
  // fetch.js:122, the `|| res.error.message` arm at the dependency install.
  const dir = tempDir("vbcdx-cov-v10-npm-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "example-tool", version: "1.0.0", dependencies: { left: "^1.0.0" } }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "example-tool", version: "1.0.0", lockfileVersion: 3, packages: {} }));

  const failing = { error: new Error("the spawn failed without an errno"), status: null, signal: null, stdout: "", stderr: "" };
  const err = withBuiltinMock(t, cp, "spawnSync", () => failing, () => refusal(() => installDependencies(dir, "Source tool", { PATH: "/usr/bin:/bin" })));

  assert.equal(err.name, "InstallerError");
  assert.equal(err.code, EXIT.CONFIG);
  assert.equal(err.message, "Source tool: npm could not run (the spawn failed without an errno).");
});
