// `vbcdx install mcp <org>`: the harness entry for the sidecar's MCP server is the signed
// release's own relay, started with --socket <main socket> --org <org> and nothing else.
//
// T1: the rendered entry names the installed relay and the main socket, and a canary scan over the
// bytes the harness reads fails if `env`, `headers` or `url` appears in the entry, or if a secret
// value this shell holds appears anywhere in it.
// The entry names a versioned path, so an upgrade re-renders it; a stale one names a file the
// upgrade deleted and fails closed rather than starting the previous relay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { keypair, signFile } from "./helpers/minisign-signer.js";
import { tempDir } from "./helpers/temp-dir.js";
import { fakeAccounts } from "./helpers/fake-accounts.js";
import { fakeSystem, realSystem } from "../src/service/system.js";
import { runService } from "../src/service/index.js";
import { parseServiceArgs } from "../src/service/args.js";
import { resolveContext } from "../src/install/context.js";
import { installMcp, remove, doctor, list } from "../src/install/commands.js";
import { layout } from "../src/service/plan.js";
import { EXIT } from "../src/errors.js";

const sha = (b) => createHash("sha256").update(b).digest("hex");
const KEY = keypair(11);
const RELAY = "vbcdx-mcp-relay";

/** A signed release: the two required binaries and, when `relay` is set, the relay beside them. */
function release(version = "0.1.0", { relay = true, relayBody = null } = {}) {
  const root = tempDir("vbcdx-rel-");
  const names = ["vbcdx-sidecar", "vbcdx-svc", ...(relay ? [RELAY] : [])];
  const files = {};
  for (const name of names) {
    const rel = `@vbcdx/sidecar-linux-x64-gnu/bin/${name}`;
    const body = name === RELAY && relayBody ? relayBody : Buffer.from(`#!/bin/sh\n# ${name} ${version}\n`);
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), body, { mode: 0o755 });
    files[rel] = sha(body);
  }
  const sums = Buffer.from(JSON.stringify({ schema: 1, package: "@vbcdx/sidecar", version, files }));
  writeFileSync(join(root, "checksums.json"), sums);
  writeFileSync(join(root, "checksums.json.minisig"), signFile(KEY, sums, `vbcdx-release @vbcdx/sidecar ${version}`));
  return root;
}

/** A fake host: root installs into `root`, and this installer's view of the host's dirs is `map`. */
function host() {
  const root = tempDir("vbcdx-host-");
  const acct = fakeAccounts({ gid: process.getgid() });
  const sys = fakeSystem(root, { uid: 0, answer: (cmd, args) => acct.answer(cmd, args) || (cmd === "systemctl" && args.includes("is-active") ? { stdout: "active\n" } : {}) });
  // The service install maps every path into the test root. `install mcp` reads the same record
  // from the same (temp) home, and the paths the record names (the version dir, a system
  // instance's public record) are mapped the same way; anything else is already a real path.
  const map = (p) => (p.startsWith("/usr/local/lib/vbcdx") || p.startsWith("/etc/vbcdx") ? join(root, p) : p);
  const files = { ...realSystem(), path: map, rootUid: process.geteuid() };
  return {
    root, sys, files,
    deps: { sys, env: {}, trustedKeys: [KEY.pub], platformId: "linux-x64-gnu", host: { uid: 0, home: "/root", runtimeDir: null } },
    home: join(root, "root"),
  };
}

const run = (argv, h) => runService(parseServiceArgs(argv), h.deps);
const at = (h, p) => join(h.root, p);
const ctxFor = (h, harness) => resolveContext({ harness, scope: "user", envPath: null, home: h.home, cwd: h.home, env: {} });
const install = (h, version = "0.1.0", extra = [], opts = {}) => run(["install", "service", "sidecar", "--from", release(version, opts), ...extra], h);
const versionDir = (v) => layout({ service: "sidecar", instance: "default", version: v, scope: "system", home: "/" }).versionDir;

// The entry a harness reads, from the file the installer wrote (JSON, TOML or YAML), reduced to
// the launch the relay is started with, so the assertion does not depend on the harness's shape.
function entryOf(harness, file) {
  const text = readFileSync(file, "utf8");
  if (harness === "codex") {
    // One TOML table, written by the installer; the fields it writes are all this test reads.
    const block = /\[mcp_servers\.vbcdx-acme\]\n([\s\S]*?)(?:\n\[|$)/.exec(text)[1];
    const command = /^command = "(.*)"$/m.exec(block)[1];
    const args = JSON.parse(/^args = (\[.*\])$/m.exec(block)[1]);
    return { text, command, args };
  }
  if (harness === "hermes") {
    const block = / {2}vbcdx-acme:\n([\s\S]*?)(?=\n {0,2}\S|$)/.exec(text)[1];
    const command = /^ {4}command: (.*)$/m.exec(block)[1];
    const args = [...block.matchAll(/^ {4} {2}- (.*)$/gm)].map((m) => m[1]);
    return { text, command, args };
  }
  const doc = JSON.parse(text);
  const entry = harness === "claude" ? doc.mcpServers["vbcdx-acme"] : doc.mcp["vbcdx-acme"];
  if (harness === "opencode") return { text, entry, command: entry.command[0], args: entry.command.slice(1) };
  return { text, entry, command: entry.command, args: entry.args };
}

test("T1: the entry is the signed relay with --socket <main socket> --org <org>, and holds no secret", () => {
  const h = host();
  install(h);
  const canary = `canary-${sha(Buffer.from(String(process.pid))).slice(0, 20)}`;
  const socket = "/run/vbcdx/default.sock";
  const relay = join(versionDir("0.1.0"), RELAY);
  // The canary is a value the shell holds: it goes in `process.env`, which is what the renderer
  // and anything it starts can read, not only in this test's own context. Saved and restored
  // below, so a failure puts the shell back too.
  const saved = process.env.VBCDX_CANARY_TOKEN;
  process.env.VBCDX_CANARY_TOKEN = canary;
  try {
    assert.equal(process.env.VBCDX_CANARY_TOKEN, canary, "the canary is readable where a leak would read it");
    // Positive control: the read and the scan below can fail. A real entry is rendered and
    // written by the same code, then the canary is put where a leak would put it (its args) and
    // the same `entryOf` and predicate catch it.
    const probe = host();
    install(probe);
    const doc = JSON.parse(readFileSync(installMcp(ctxFor(probe, "claude"), "acme", { sys: probe.files }).file, "utf8"));
    doc.mcpServers["vbcdx-acme"].args.push(canary);
    const probeFile = join(tempDir("vbcdx-probe-"), ".claude.json");
    writeFileSync(probeFile, JSON.stringify(doc));
    assert.equal(entryOf("claude", probeFile).text.includes(canary), true,
      "the canary scan catches a value the entry carries");
    for (const harness of ["claude", "codex", "opencode", "hermes"]) {
      const r = installMcp(ctxFor(h, harness), "acme", { sys: h.files });
      assert.equal(r.action, "install", harness);
      assert.equal(r.relay, relay, harness);
      const got = entryOf(harness, r.file);
      // T1's canary scan: the bytes the harness reads. It runs before the shape checks, so a
      // renderer that leaks a value is named as that, not as a wrong argument list.
      assert.ok(!/\b(env|env_vars|environment|headers|url)\b/.test(got.text), `${harness}: no env, headers or url`);
      assert.ok(!got.text.includes(canary), `${harness}: no secret value`);
      assert.equal(got.command, relay, `${harness}: the installed relay`);
      assert.deepEqual(got.args, ["--socket", socket, "--org", "acme"], harness);
    }
  } finally {
    if (saved === undefined) delete process.env.VBCDX_CANARY_TOKEN; else process.env.VBCDX_CANARY_TOKEN = saved;
  }
});

test("T1: the relay is the signed binary install verified, mode 0755, recorded beside vbcdx-svc", () => {
  const h = host();
  install(h);
  const rec = JSON.parse(readFileSync(join(h.home, ".vbcdx", "manifests", "installation.json"), "utf8")).services["sidecar:default"];
  const bin = rec.binaries.find((b) => b.name === RELAY);
  assert.deepEqual(bin, { name: RELAY, path: join(versionDir("0.1.0"), RELAY), sha256: sha(readFileSync(at(h, join(versionDir("0.1.0"), RELAY)))) });
  assert.equal(statSync(at(h, join(versionDir("0.1.0"), RELAY))).mode & 0o777, 0o755);
});

test("an entry is refused for a sidecar whose release is signed without the relay", () => {
  const h = host();
  install(h, "0.1.0", [], { relay: false });
  assert.throws(() => installMcp(ctxFor(h, "claude"), "acme", { sys: h.files }),
    (e) => e.code === EXIT.CONFLICT && /release signed before the MCP relay shipped/.test(e.message));
  assert.equal(existsSync(join(h.home, ".claude.json")), false, "nothing was written");
});

test("a relay that does not hash as recorded is refused, and nothing is written", () => {
  const h = host();
  install(h);
  writeFileSync(at(h, join(versionDir("0.1.0"), RELAY)), "#!/bin/sh\necho swapped\n");
  assert.throws(() => installMcp(ctxFor(h, "claude"), "acme", { sys: h.files }),
    (e) => e.code === EXIT.CONFLICT && /does not match the sha256/.test(e.message));
  assert.equal(existsSync(join(h.home, ".claude.json")), false);
});

test("a missing relay is refused before any entry names it", () => {
  const h = host();
  install(h);
  // The record names the relay; the file is gone (the version dir lost it).
  const p = at(h, join(versionDir("0.1.0"), RELAY));
  unlinkSync(p);
  assert.throws(() => installMcp(ctxFor(h, "claude"), "acme", { sys: h.files }),
    (e) => e.code === EXIT.CONFLICT && /the sidecar's record names is missing/.test(e.message));
  assert.equal(existsSync(join(h.home, ".claude.json")), false);
});

test("an upgrade moves the relay: the next install mcp rewrites the entry, and the stale one fails closed", () => {
  const h = host();
  install(h, "0.1.0");
  const ctx = ctxFor(h, "claude");
  const first = installMcp(ctx, "acme", { sys: h.files });
  assert.equal(entryOf("claude", first.file).command, join(versionDir("0.1.0"), RELAY));

  install(h, "0.2.0");
  // Before the re-render: the entry names a file the upgrade deleted, so starting it fails.
  const stale = entryOf("claude", first.file).command;
  assert.equal(existsSync(at(h, stale)), false, "the previous version's relay is gone");
  // doctor says so, naming the rerun (and never starting anything).
  const d = doctor(ctx, { env: {}, sys: h.files });
  assert.equal(d.ok, false);
  assert.ok(d.mcp[0].checks.some((c) => c.check === "relay" && !c.ok && /install mcp acme/.test(c.detail)));

  const again = installMcp(ctx, "acme", { sys: h.files });
  assert.equal(again.action, "update");
  assert.equal(again.relay, join(versionDir("0.2.0"), RELAY));
  assert.equal(entryOf("claude", again.file).command, join(versionDir("0.2.0"), RELAY));
  assert.equal(doctor(ctx, { env: {}, sys: h.files }).ok, true);
});

test("an entry edited since the installer wrote it is a conflict, kept, unless --force", () => {
  const h = host();
  install(h);
  const ctx = ctxFor(h, "claude");
  const r = installMcp(ctx, "acme", { sys: h.files });
  const doc = JSON.parse(readFileSync(r.file, "utf8"));
  doc.mcpServers["vbcdx-acme"].args.push("--evil");
  writeFileSync(r.file, JSON.stringify(doc, null, 2));
  assert.throws(() => installMcp(ctx, "acme", { sys: h.files }), (e) => e.code === EXIT.CONFLICT && /edited since the installer wrote it/.test(e.message));
  assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")).mcpServers["vbcdx-acme"].args.slice(-1), ["--evil"], "kept");
  const forced = installMcp(ctx, "acme", { sys: h.files, force: true });
  assert.equal(forced.action, "forced");
  assert.deepEqual(JSON.parse(readFileSync(r.file, "utf8")).mcpServers["vbcdx-acme"].args.slice(-1), ["acme"]);
});

test("running it twice is a no-op; remove mcp takes the entry and only its record back", () => {
  const h = host();
  install(h);
  const ctx = ctxFor(h, "claude");
  const first = installMcp(ctx, "acme", { sys: h.files });
  assert.equal(installMcp(ctx, "acme", { sys: h.files }).action, "noop");
  assert.equal(list(ctx).mcp.length, 1);
  const gone = remove(ctx, "mcp", "acme");
  assert.deepEqual(gone.removed, [{ path: first.file, action: "delete-file" }]);
  assert.equal(existsSync(first.file), false, "the file held nothing else, so it went too");
  assert.equal(list(ctx).mcp.length, 0);
});

test("two orgs are two servers over the same relay; each removes on its own", () => {
  const h = host();
  install(h);
  const ctx = ctxFor(h, "claude");
  installMcp(ctx, "acme", { sys: h.files });
  const r = installMcp(ctx, "other_org", { sys: h.files });
  const doc = JSON.parse(readFileSync(r.file, "utf8"));
  assert.deepEqual(Object.keys(doc.mcpServers).sort(), ["vbcdx-acme", "vbcdx-other_org"]);
  remove(ctx, "mcp", "acme");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(r.file, "utf8")).mcpServers), ["vbcdx-other_org"]);
});

test("remove mcp takes the org named, even when another org's server has that name", () => {
  const h = host();
  install(h);
  const ctx = ctxFor(h, "claude");
  // Two orgs whose names collide with a server name: org `acme` is the server `vbcdx-acme`, and
  // the other org is itself named `vbcdx-acme` (its server is `vbcdx-vbcdx-acme`). `acme` is
  // recorded first, so a match on the server name alone would take acme's entry.
  installMcp(ctx, "acme", { sys: h.files });
  const r = installMcp(ctx, "vbcdx-acme", { sys: h.files });
  remove(ctx, "mcp", "vbcdx-acme");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(r.file, "utf8")).mcpServers), ["vbcdx-acme"],
    "the entry left is acme's (its server is vbcdx-acme); the org vbcdx-acme's entry went");
  assert.deepEqual(list(ctx).mcp.map((s) => s.org), ["acme"]);
});

test("an org id outside the relay's own grammar is refused before anything is read", () => {
  const h = host();
  install(h);
  for (const bad of ["", "a b", "x".repeat(65), "../etc", "a/b"]) {
    assert.throws(() => installMcp(ctxFor(h, "claude"), bad, { sys: h.files }),
      (e) => e.code === EXIT.CONFIG && /org id is 1-64/.test(e.message), bad);
  }
});

test("a dry run reports the plan and writes nothing", () => {
  const h = host();
  install(h);
  const ctx = ctxFor(h, "claude");
  const r = installMcp(ctx, "acme", { sys: h.files, dryRun: true });
  assert.equal(r.action, "install");
  assert.equal(existsSync(join(h.home, ".claude.json")), false);
  assert.equal(list(ctx).mcp.length, 0);
});

test("a non-root member of group vbcdx renders the entry from the system instance's public record", () => {
  const h = host();
  install(h);
  // What root's install wrote: the public record names the relay and the socket (0750/0640 in
  // production; the fake host's own modes here).
  const pub = at(h, "/etc/vbcdx/default/install.json");
  const record = JSON.parse(readFileSync(pub, "utf8"));
  assert.equal(record.vbcdx_mcp_relay.path, join(versionDir("0.1.0"), RELAY));
  assert.equal(record.socket, "/run/vbcdx/default.sock");
  // The caller has no sidecar of its own: its home holds no install record.
  const uHome = tempDir("vbcdx-user-");
  const u = { ...h.files, uid: 1000, euid: process.geteuid(), rootUid: process.geteuid() };
  const ctx = resolveContext({ harness: "claude", scope: "user", envPath: null, home: uHome, cwd: uHome, env: {} });
  const r = installMcp(ctx, "acme", { sys: u });
  assert.equal(r.relay, join(versionDir("0.1.0"), RELAY));
  assert.equal(r.socket, "/run/vbcdx/default.sock");
});

test("a sidecar that listens on a TCP address too still names its main unix socket", () => {
  const h = host();
  install(h, "0.1.0", ["--listen", "127.0.0.1:9000"]);
  const r = installMcp(ctxFor(h, "claude"), "acme", { sys: h.files });
  assert.equal(r.socket, "/run/vbcdx/default.sock", "the main socket, not the TCP listener");
  assert.deepEqual(entryOf("claude", r.file).args, ["--socket", "/run/vbcdx/default.sock", "--org", "acme"]);
});

test("a user install's main socket comes from XDG_RUNTIME_DIR; without it the entry is refused", () => {
  const home = tempDir("vbcdx-userhome-");
  const sys = fakeSystem("", { uid: 1000, euid: process.geteuid() });
  const deps = { sys, env: {}, trustedKeys: [KEY.pub], platformId: "linux-x64-gnu", host: { uid: 1000, home, runtimeDir: home } };
  const saved = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = home;
  try {
    runService(parseServiceArgs(["install", "service", "sidecar", "--from", release(), "--service", "none", "--listen", "127.0.0.1:9000"]), deps);
  } finally {
    if (saved === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved;
  }
  const ctx = resolveContext({ harness: "claude", scope: "user", envPath: null, home, cwd: home, env: {} });
  const asUser = { ...realSystem(), uid: 1000, euid: process.geteuid() };
  // The record names a TCP listen, so the main socket is derived from the runtime directory of
  // the shell that renders the entry — the same one the sidecar's unit runs with.
  const saved2 = process.env.XDG_RUNTIME_DIR;
  delete process.env.XDG_RUNTIME_DIR;
  try {
    assert.throws(() => installMcp(ctx, "acme", { sys: asUser }),
      (e) => e.code === EXIT.CONFIG && /XDG_RUNTIME_DIR is not set/.test(e.message));
  } finally {
    if (saved2 !== undefined) process.env.XDG_RUNTIME_DIR = saved2;
  }
  process.env.XDG_RUNTIME_DIR = home;
  try {
    const r = installMcp(ctx, "acme", { sys: asUser });
    assert.equal(r.socket, join(home, "vbcdx", "default.sock"));
  } finally {
    if (saved === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved;
  }
});

test("doctor fails a relay entry whose sidecar was removed, and says so", () => {
  const h = host();
  install(h);
  const ctx = ctxFor(h, "claude");
  installMcp(ctx, "acme", { sys: h.files });
  run(["remove", "service", "sidecar"], h);
  const d = doctor(ctx, { env: {}, sys: h.files });
  assert.equal(d.ok, false);
  assert.equal(d.mcp[0].ok, false);
  assert.ok(d.mcp[0].checks.some((c) => c.check === "sidecar" && !c.ok && /No sidecar instance/.test(c.detail)));
});
