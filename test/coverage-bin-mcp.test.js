// The entrypoint's own output for `install mcp` and for `doctor` over a relay entry.
//
// Both arms are reached by running the real bin/vbcdx.js in this process, as the installer's own
// coverage test does for a service failure: a child process started from the checkout reports its
// ranges under paths the coverage tool drops, so only a process that loaded this bin/vbcdx.js
// takes the arm for the file that ships. Each command is one import (a query string makes a second
// module instance of the same file), so process.argv and the host answers are set before it.
//
// The host is a non-root user with a sidecar of their own in a scratch HOME: a user-scope install
// writes nothing outside it, which is also the case these commands are for (an agent's user
// rendering the entry for the sidecar they run).

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { keypair, signFile } from "./helpers/minisign-signer.js";
import { tempDir } from "./helpers/temp-dir.js";
import { fakeSystem } from "../src/service/system.js";
import { runService } from "../src/service/index.js";
import { parseServiceArgs } from "../src/service/args.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");
// A chunk of the harness's own output: printable text only (String(x); the runner's frames carry
// control bytes, which is how they are told apart here).
const textOf = (chunk) => {
  const s = String(chunk);
  return /[\u0000-\u0008\u000e-\u001f]/.test(s) ? "" : s;
};
const KEY = keypair(13);

/** A signed release carrying the two required binaries and the relay. */
function release(version = "0.1.0") {
  const root = tempDir("vbcdx-bin-rel-");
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

/** A scratch HOME with a user-scope sidecar installed in it, and the relay's path. */
function userHome() {
  const home = tempDir("vbcdx-bin-home-");
  const sys = fakeSystem("", { uid: 1000, euid: process.geteuid() });
  const deps = { sys, env: {}, trustedKeys: [KEY.pub], platformId: "linux-x64-gnu", host: { uid: 1000, home, runtimeDir: home } };
  runService(parseServiceArgs(["install", "service", "sidecar", "--from", release(), "--service", "none"]), deps);
  // install refuses a user-scope home with no harness configuration (src/install/context.js).
  mkdirSync(join(home, ".claude"), { recursive: true });
  return { home, relay: join(home, ".vbcdx", "lib", "sidecar", "0.1.0", "vbcdx-mcp-relay") };
}

/** Run the real entrypoint in this process and return {code, out, err}. */
async function cli(t, { home, argv, query }) {
  const savedArgv = process.argv;
  const savedHome = process.env.HOME;
  const savedRuntime = process.env.XDG_RUNTIME_DIR;
  let out = "";
  let err = "";
  try {
    process.argv = [process.execPath, "vbcdx", ...argv];
    process.env.HOME = home;
    process.env.XDG_RUNTIME_DIR = home;
    t.mock.method(process, "getuid", () => 1000);
    // The test runner writes its own TAP frames through this same stream (they carry control
    // bytes the harness's text never does), so only the printable chunks are kept.
    t.mock.method(process.stdout, "write", (chunk) => { out += textOf(chunk); return true; });
    t.mock.method(process.stderr, "write", (chunk) => { err += textOf(chunk); return true; });
    syncBuiltinESMExports();
    const exited = new Promise((resolve) => { t.mock.method(process, "exit", (code) => resolve(code)); });
    await import(`../bin/vbcdx.js?${query}`);
    return { code: await exited, out, err };
  } finally {
    process.argv = savedArgv;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = savedRuntime;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test("install mcp through the entrypoint reports the relay, the socket and the file", async (t) => {
  const { home, relay } = userHome();
  const r = await cli(t, { home, argv: ["install", "mcp", "acme", "--harness=claude"], query: "install-mcp" });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.err, "");
  const lines = r.out.trimEnd().split("\n");
  assert.equal(lines[0], 'Applied sidecar MCP server vbcdx-acme for claude: install');
  assert.equal(lines[1], `  relay ${relay} (sidecar 0.1.0, instance default)`);
  assert.equal(lines[2], `  socket ${join(home, "vbcdx", "default.sock")}`);
  assert.equal(lines[3], `  ${join(home, ".claude.json")}`);
});
