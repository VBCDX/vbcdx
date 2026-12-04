// `vbcdx doctor` over a relay entry, through the real entrypoint.
//
// The arm is reached in this process for the same reason as the `install mcp` report's: a child
// started from the checkout reports ranges under paths the coverage tool drops. One import of
// bin/vbcdx.js, with the argv and the host answers set before it, as the installer's own coverage
// test does for a service failure. The entry itself is written by installMcp, in-process, so this
// file has no second CLI round trip (a second import of the same entrypoint is not needed).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { keypair, signFile } from "./helpers/minisign-signer.js";
import { tempDir } from "./helpers/temp-dir.js";
import { fakeSystem, realSystem } from "../src/service/system.js";
import { runService } from "../src/service/index.js";
import { parseServiceArgs } from "../src/service/args.js";
import { resolveContext } from "../src/install/context.js";
import { installMcp } from "../src/install/commands.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const textOf = (chunk) => {
  const s = String(chunk);
  return /[\u0000-\u0008\u000e-\u001f]/.test(s) ? "" : s;
};
const KEY = keypair(17);

function release(version = "0.1.0") {
  const root = tempDir("vbcdx-bin-doc-rel-");
  const files = {};
  for (const name of ["vbcdx-sidecar", "vbcdx-svc", "vbcdx-mcp-relay"]) {
    const rel = `@vbcdx/sidecar-linux-x64-gnu/bin/${name}`;
    const body = Buffer.from(`#!/bin/sh\n# ${name} ${version}\n`);
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), body, { mode: 0o755 });
    files[rel] = sha(body);
  }
  const sums = Buffer.from(JSON.stringify({ schema: 1, package: "@vbcdx/sidecar", version, files }));
  writeFileSync(join(root, "checksums.json"), sums);
  writeFileSync(join(root, "checksums.json.minisig"), signFile(KEY, sums, `vbcdx-release @vbcdx/sidecar ${version}`));
  return root;
}

test("doctor through the entrypoint reports the entry and its relay checks", async (t) => {
  const home = tempDir("vbcdx-bin-doc-home-");
  const sys = fakeSystem("", { uid: 1000, euid: process.geteuid() });
  runService(parseServiceArgs(["install", "service", "sidecar", "--from", release(), "--service", "none"]),
    { sys, env: {}, trustedKeys: [KEY.pub], platformId: "linux-x64-gnu", host: { uid: 1000, home, runtimeDir: home } });
  mkdirSync(join(home, ".claude"), { recursive: true });
  const savedRuntime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = home;
  let relay;
  try {
    const ctx = resolveContext({ harness: "claude", scope: "user", envPath: null, home, cwd: home, env: {} });
    relay = installMcp(ctx, "acme", { sys: { ...realSystem(), uid: 1000 } }).relay;
  } finally {
    if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedRuntime;
  }

  const savedArgv = process.argv;
  const savedHome = process.env.HOME;
  let out = "";
  let err = "";
  try {
    process.argv = [process.execPath, "vbcdx", "doctor", "--harness=claude"];
    process.env.HOME = home;
    process.env.XDG_RUNTIME_DIR = home;
    t.mock.method(process, "getuid", () => 1000);
    // The test runner writes its own TAP frames through this same stream (they carry control
    // bytes the harness's text never does), so only the printable chunks are kept.
    t.mock.method(process.stdout, "write", (chunk) => { out += textOf(chunk); return true; });
    t.mock.method(process.stderr, "write", (chunk) => { err += textOf(chunk); return true; });
    syncBuiltinESMExports();
    const exited = new Promise((resolve) => { t.mock.method(process, "exit", (code) => resolve(code)); });
    await import("../bin/vbcdx.js?doctor");
    assert.equal(await exited, 0, err || out);
  } finally {
    process.argv = savedArgv;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedRuntime;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(err, "");
  assert.match(out, /^ {2}vbcdx-acme \(sidecar default, org acme\): ok$/m);
  assert.match(out, /^ {4}ok +harness entry: .*\.claude\.json: as written$/m);
  assert.equal(out.includes(relay), true, "the relay is named");
  assert.match(out, /^ {4}ok +relay sha256: as recorded$/m);
});
