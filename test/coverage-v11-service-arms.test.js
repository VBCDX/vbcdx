// Coverage for the remaining untaken branches of src/service/index.js and src/service/system.js at
// this commit.
//
// Both arms are the "real host" side of a dependency the tests normally pass in: a plan built with
// no `sys` takes realSystem(), and a run by a non-root caller keeps the caller's HOME instead of
// replacing it with the passwd entry's. Each is driven through the exported caller, and the
// assertion is the value the arm produces.
//
// Arms covered here, by file and line at the commit this file was written against:
//   index.js:57    planInstall's `deps.sys || realSystem()`: a caller that passes a host and no sys
//   system.js:67   realSystem().run's `: undefined`: a non-root run keeps the caller HOME

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { keypair, signFile } from "./helpers/minisign-signer.js";
import { tempDir } from "./helpers/temp-dir.js";
import { planInstall } from "../src/service/index.js";
import { parseServiceArgs } from "../src/service/args.js";
import { realSystem } from "../src/service/system.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const KEY = keypair(21);

// @vbcdx/sidecar as its release job packs it (one platform is enough here).
function release(version = "0.1.0") {
  const root = tempDir("vbcdx-cov-v11-rel-");
  const files = {};
  for (const name of ["vbcdx-sidecar", "vbcdx-svc"]) {
    const rel = `@vbcdx/sidecar-linux-x64-gnu/bin/${name}`;
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    const body = Buffer.from(`#!/bin/sh\n# ${name} ${version}\n`);
    writeFileSync(join(root, rel), body, { mode: 0o755 });
    files[rel] = sha(body);
  }
  const sums = Buffer.from(JSON.stringify({ schema: 1, package: "@vbcdx/sidecar", version, files }));
  writeFileSync(join(root, "checksums.json"), sums);
  writeFileSync(join(root, "checksums.json.minisig"), signFile(KEY, sums, `vbcdx-release @vbcdx/sidecar ${version}`));
  return root;
}

describe("src/service/index.js planInstall", () => {
  test("planInstall with no sys in deps builds its plan from the real system", () => {
    // index.js:57. The host is given (a temp home, uid 0), so nothing is written and no record is
    // read from the real host; the sys the plan is laid out over is realSystem()'s.
    const home = tempDir("vbcdx-cov-v11-home-");
    const { plan } = planInstall(parseServiceArgs(["install", "service", "sidecar", "--from", release()]), {
      trustedKeys: [KEY.pub],
      platformId: "linux-x64-gnu",
      host: { uid: 0, home, runtimeDir: null },
    });

    assert.equal(plan.home, home);
    assert.equal(plan.scope, "system");
    // The real host's layout, not a fake root's: a temp-root system would be prefixed by the root.
    assert.equal(plan.files[0].path, "/etc/vbcdx/default/sidecar.toml");
  });
});

describe("src/service/system.js realSystem", () => {
  test("a non-root run keeps the caller HOME in the child env", (t) => {
    // system.js:67. HOME is in KEEP, so a non-root run inherits it; only a root run replaces it
    // with the passwd entry's home.
    const sentinel = tempDir("vbcdx-cov-v11-env-");
    const saved = process.env.HOME;
    process.env.HOME = sentinel;
    t.mock.method(process, "geteuid", () => 1000);
    try {
      const r = realSystem().run(process.execPath, ["-e", "process.stdout.write(process.env.HOME || '')"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, sentinel);
    } finally {
      if (saved === undefined) delete process.env.HOME;
      else process.env.HOME = saved;
    }
  });
});
