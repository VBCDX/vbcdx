// A value typed on the command line never comes back in an error: a secret
// pasted into the wrong slot (a raw token as --enroll-token-file's value, a password as a stray
// argument) must not reach the terminal or a log that captures stderr. Errors name the option,
// the kind or the position instead, and quote a word only when it is name-shaped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  INSTALL_COMMON, SIDECAR_ONLY, CONTROL_ONLY, DISPATCH_ONLY, KEYHOLE_ONLY,
  REMOVE_OPTIONS, LIST_OPTIONS, DOCTOR_OPTIONS, SERVICE_OPTIONS, parseServiceArgs,
} from "../src/service/args.js";
import { humanPlan, humanReport, redactInstance, runService, shownReport } from "../src/service/index.js";
import { buildPlan, parseDispatch, parseKeyhole, PROFILES } from "../src/service/plan.js";
import { fakeSystem } from "../src/service/system.js";
import { NOT_SHOWN, redactTyped, shownOption, shownWord, word } from "../src/shown.js";
import { keypair, signFile } from "./helpers/minisign-signer.js";
import { tempDir } from "./helpers/temp-dir.js";
import { FIXTURE_PACK_DIR } from "./helpers/fixture-pack.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const C = "SECRETVALUE123";
// The other realistic secret shape: lowercase hex, which is otherwise name-shaped.
const HEX = "a3f9c2e8b1d4f6a0c9e2b7d1f4a8c3e6";
// Canary shapes the code may transform before quoting them: each value, and the core that any
// copy of it (resolved, JSON-escaped, without its trailing "/") still contains.
const SHAPES = [
  [C, C],
  [HEX, HEX],
  ["./SECRET-SLASH-9X/", "SECRET-SLASH-9X"], // relative, with a trailing "/": resolve() rewrites it
  ['~/SECRET9TILDE"Q\\Z', "SECRET9TILDE"], // ~, a quote and a backslash: JSON-escaping rewrites it
];

// The registry every case is pointed at. A service install asks npm for `@vbcdx/sidecar` before it
// plans anything, and the child environment keeps npm's registry settings (src/service/system.js's
// kept()), so setting both here reaches npm whatever the host's ~/.npmrc says. It is not a URL npm
// can dial: it refuses at once, where a dead host:port would stall the scan for npm's retry time.
const NO_REGISTRY = "not-a-url";

// A private HOME and cwd, and an `npm` that fails at once, so no case reaches a registry or a
// real install: every case is a dry run or read-only.
function sandbox() {
  const home = mkdtempSync(join(tmpdir(), "vbcdx-echo-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(bin, "npm"), 0o755);
  // A harness home and a real config file, so the rows that load a pack get as far as planning.
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, "cfg.env"), `VBCDX_AGENTS_BASE_DIR=${home}/state\nVBCDX_AGENTS_CREDENTIALS_DIR=${home}/creds\nVBCDX_AGENTS_CLAUDE_CONFIG_DIR=${home}/.claude\n`);
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_RUNTIME_DIR: home, TMPDIR: home,
    npm_config_registry: NO_REGISTRY, "npm_config_@vbcdx:registry": NO_REGISTRY };
  const run = (b, argv) => spawnSync(process.execPath, [join(ROOT, "bin", b), ...argv], { encoding: "utf8", env, cwd: home, timeout: 30000 });
  return { home, run };
}

const VALUED = new Set(["--instance", "--version", "--from", "--service", "--listen", "--control-plane", "--tunnel", "--tunnel-name",
  "--enroll-token-file", "--link-listen", "--control-url", "--public-url", "--service-cert", "--control-ca"]);

/** Every command form × every option it takes (=value and space forms), an unknown option, a
 *  `--<value>` key, a stray positional, and the canary in each word and name slot. */
function cases(C, home) {
  const out = [];
  const add = (b, argv) => out.push({ b, argv });
  const svc = [
    [["install", "service", "sidecar"], [...INSTALL_COMMON, ...SIDECAR_ONLY, ...CONTROL_ONLY, ...DISPATCH_ONLY, ...KEYHOLE_ONLY], true],
    [["install", "service", "control-plane"], [...CONTROL_ONLY], true],
    [["install", "service", "keyhole-server"], [...DISPATCH_ONLY, ...KEYHOLE_ONLY], true],
    [["remove", "service", "sidecar"], REMOVE_OPTIONS, true],
    [["list", "services"], LIST_OPTIONS, false],
    [["doctor", "--service", "sidecar"], DOCTOR_OPTIONS.filter((o) => o !== "--service"), false],
    [["service", "sidecar", "status"], SERVICE_OPTIONS, false],
  ];
  for (const [base, opts, dry] of svc) {
    const tail = dry ? ["--dry-run"] : [];
    for (const o of opts) {
      add("vbcdx.js", [...base, `${o}=${C}`, ...tail]);
      if (VALUED.has(o)) add("vbcdx.js", [...base, o, C, ...tail]);
    }
    add("vbcdx.js", [...base, `--bogus=${C}`, ...tail]);
    add("vbcdx.js", [...base, `--${C}`, ...tail]);
    add("vbcdx.js", [...base, C, ...tail]);
  }
  // The enrollment token file is the realistic slot for a pasted token.
  add("vbcdx.js", ["install", "service", "sidecar", "--control-plane", "tunnel://cp.example:7443", `--enroll-token-file=${C}`, "--dry-run"]);
  add("vbcdx.js", ["install", "service", "sidecar", "--control-plane", "tunnel://cp.example:7443", "--enroll-token-file", `/home/u/${C}`, "--dry-run"]);
  for (const argv of [["install", "service", C, "--dry-run"], ["remove", "service", C], ["doctor", "--service", C], ["service", C, "status"],
    ["service", "sidecar", C], ["config", "service", C], ["config", "service", `--${C}`], ["config", "service", `--instance=${C}`]]) add("vbcdx.js", argv);
  const harness = [
    ["install", "agent", "code-agent", "--harness=claude", "--dry-run"],
    ["install", "skill", "x", "--harness=claude", "--dry-run"],
    ["install", "tool", "x", "--harness=claude", "--dry-run"],
    ["remove", "agent", "code-agent", "--harness=claude", "--dry-run"],
    ["list", "--harness=claude"],
    ["doctor", "--harness=claude"],
    ["packs"],
    ["fetch"],
    ["sources"],
  ];
  for (const base of harness) {
    for (const o of ["--harness", "--scope", "--env", "--pack", "--lock", "--sources", "--store", "--overlay"]) {
      add("vbcdx.js", [...base, `${o}=${C}`]);
      add("vbcdx.js", [...base, `${o}=/abs/${C}`]);
    }
    for (const o of ["--force", "--dry-run", "--quiet", "--json"]) add("vbcdx.js", [...base, `${o}=${C}`]);
    add("vbcdx.js", [...base, `--bogus=${C}`]);
    add("vbcdx.js", [...base, `--${C}`]);
    add("vbcdx.js", [...base, C]);
  }
  for (const argv of [[C], ["install", C, "x", "--harness=claude"], ["install", "agent", C, "--harness=claude", "--dry-run"],
    ["install", "agent", `code-agent,${C}`, "--harness=claude", "--dry-run"]]) add("vbcdx.js", argv);
  // With a loaded pack and a real config, an agent list reaches the planner, which checks each
  // piece against the pack's roles (a lowercase hex piece passes the id shape check).
  add("vbcdx.js", ["install", "agent", `code-agent,${C}`, "--harness=claude", "--dry-run", `--pack=${FIXTURE_PACK_DIR}`]);
  add("vbcdx-dev-agents.js", ["init", "--harness=claude", `--env=${home}/cfg.env`, `--pack=${FIXTURE_PACK_DIR}`, `--agents=code-agent,${C}`, "--dry-run"]);
  // The name slots that reach an error after parsing: a skill or tool name, a package spec or path.
  for (const argv of [["install", "skill", C, "--harness=claude", "--dry-run"], ["remove", "skill", C, "--harness=claude"],
    ["install", "tool", C, "--harness=claude", "--dry-run"], ["remove", "tool", C, "--harness=claude"],
    ["install", "tool", `/abs/${C}`, "--harness=claude", "--dry-run"]]) add("vbcdx.js", argv);
  // The deprecated alias.
  add("vbcdx-dev-agents.js", [C]);
  for (const o of ["--harness", "--env", "--agents", "--pack", "--overlay", "--scope", "--lock", "--store"]) {
    add("vbcdx-dev-agents.js", ["init", "--harness=claude", "--env=/nonexistent.env", `${o}=${C}`, "--dry-run"]);
    add("vbcdx-dev-agents.js", ["init", "--harness=claude", "--env=/nonexistent.env", `${o}=/abs/${C}`, "--dry-run"]);
  }
  add("vbcdx-dev-agents.js", ["init", "--harness=claude", "--env=/nonexistent.env", `--bogus=${C}`]);
  add("vbcdx-dev-agents.js", ["init", "--harness=claude", "--env=/nonexistent.env", C]);
  return out;
}

// Every row must end as the CLI decided, never as a crash: an exit code from the installer's
// taxonomy (0, or 2–6), not 1 (a fatal bug) and not a signal or timeout.
const DECIDED = new Set([0, 2, 3, 4, 5, 6]);
const CASES_PER_SHAPE = 333;

for (const [value, core] of SHAPES) {
  test(`no command, option or argument slot echoes a typed value, in any form (${JSON.stringify(value)})`, () => {
    const { home, run } = sandbox();
    try {
      const all = cases(value, home);
      assert.equal(all.length, CASES_PER_SHAPE, "the table's size (update CASES_PER_SHAPE with the table)");
      const leaks = [];
      const crashed = [];
      let failed = 0;
      for (const c of all) {
        const r = run(c.b, c.argv);
        if (!DECIDED.has(r.status)) crashed.push(`${c.b} ${c.argv.join(" ")}: exit ${r.status} ${r.signal || ""}`);
        if (r.status !== 0) failed++;
        const text = (r.stdout || "") + (r.stderr || "");
        if (text.includes(core)) leaks.push(`${c.b} ${c.argv.join(" ")}: ${text.split("\n").find((l) => l.includes(core))}`);
      }
      assert.deepEqual(leaks, []);
      assert.deepEqual(crashed, []);
      // The table must exercise errors: most cases are refused (a canary is never a valid value).
      assert.ok(failed > all.length * 0.8, `${failed}/${all.length} cases failed`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

// The one string a user reads where the installer withholds a value. It is the same one the rest of
// the CLI already prints for a typed word (shownWord), so nothing new reaches the terminal.
test("the withheld value reads <not shown>, and redactInstance touches only the instance's own shapes", () => {
  assert.equal(NOT_SHOWN, "<not shown>");
  // A version and words that contain the value between other characters are not the instance.
  for (const keep of ["0.1.0-dev.13", "no 0.1.0-dev.7 release", "the dev-null device", "developer", "a cat sat on a mat"]) {
    assert.equal(redactInstance(keep, "dev"), keep, keep);
  }
  const dev = (t) => redactInstance(t, "dev");
  assert.equal(dev("  dir 0700 vbcdx:vbcdx /var/lib/vbcdx/dev"), `  dir 0700 vbcdx:vbcdx /var/lib/vbcdx/${NOT_SHOWN}`);
  assert.equal(dev("  listen unix:/run/vbcdx/dev.sock"), `  listen unix:/run/vbcdx/${NOT_SHOWN}.sock`);
  assert.equal(dev("  listen unix:/run/vbcdx/dev.admin.sock"), `  listen unix:/run/vbcdx/${NOT_SHOWN}.admin.sock`);
  assert.equal(dev("/etc/systemd/system/vbcdx-sidecar-dev.service"), `/etc/systemd/system/vbcdx-sidecar-${NOT_SHOWN}.service`);
  assert.equal(dev("vbcdx-sidecar-dev.service"), `vbcdx-sidecar-${NOT_SHOWN}.service`);
  assert.equal(dev("--instance dev --instance-dir /etc/vbcdx/dev"), `--instance ${NOT_SHOWN} --instance-dir /etc/vbcdx/${NOT_SHOWN}`);
  assert.equal(dev("--instance=dev"), `--instance=${NOT_SHOWN}`);
  assert.equal(dev('"instance": "dev"'), `"instance": "${NOT_SHOWN}"`);
  assert.equal(dev("Description=vbcdx sidecar (instance dev)"), `Description=vbcdx sidecar (instance ${NOT_SHOWN})`);
  // A record installed with --service none: the service action's error quotes the value after the
  // service word, not after `instance `, so it has its own rule; another sentence keeps it.
  assert.equal(dev('sidecar "dev" was installed with --service none: run it in the foreground.'),
    `sidecar "${NOT_SHOWN}" was installed with --service none: run it in the foreground.`);
  assert.equal(dev('sidecar "dev" was installed with --service systemd: run it'),
    'sidecar "dev" was installed with --service systemd: run it');
  // A bare value is not a line shape: redactInstance leaves it; a report's own `instance` field is
  // compared as a value by shownReport instead.
  assert.equal(dev("dev"), "dev");
  assert.equal(shownReport({ instance: "dev", unit: "vbcdx-sidecar-dev.service" }, "dev").instance, NOT_SHOWN);
  // The default was not typed, so nothing is redacted for it.
  assert.equal(shownReport({ instance: "default", unit: "vbcdx-sidecar-default.service" }, "default").instance, "default");
  // The directory segment is the instance wherever it sits in a path; the rest of the path stays.
  assert.equal(dev("  file 0640 root:vbcdx /etc/vbcdx/dev/sidecar.toml"), `  file 0640 root:vbcdx /etc/vbcdx/${NOT_SHOWN}/sidecar.toml`);
  // The service's own directory and the shared library root are not the instance, even when the
  // instance is spelled like them.
  for (const name of ["sidecar", "lib", "vbcdx"]) {
    for (const keep of ["  dir 0755 root:root /usr/local/lib/vbcdx", "  binary 0755 /usr/local/lib/vbcdx/sidecar/0.1.0/vbcdx-svc"]) {
      assert.equal(redactInstance(keep, name), keep, `${name}: ${keep}`);
    }
  }
  // The directories a plan does put it under: each profile root, the user state root, and a
  // user-scope socket under the caller's runtime directory.
  assert.equal(dev("/etc/vbcdx/dev/sidecar.toml"), `/etc/vbcdx/${NOT_SHOWN}/sidecar.toml`);
  assert.equal(dev("/home/u/.vbcdx/services/dev"), `/home/u/.vbcdx/services/${NOT_SHOWN}`);
  assert.equal(dev("/run/user/1000/vbcdx/dev.sock"), `/run/user/1000/vbcdx/${NOT_SHOWN}.sock`);
  // The unit names the same state dir itself (StateDirectory=), which the plan prints with it.
  assert.equal(dev("StateDirectory=vbcdx/dev"), `StateDirectory=vbcdx/${NOT_SHOWN}`);
  // A one-letter instance rewrites its shapes and no other word.
  assert.equal(redactInstance("a cat sat on a mat", "a"), "a cat sat on a mat");
  assert.equal(redactInstance("/var/lib/vbcdx/a", "a"), `/var/lib/vbcdx/${NOT_SHOWN}`);
});

// A plan reached with no npm and no registry: --from is a release signed here with a test key, and
// planInstall is given that key. The scan above cannot reach the planner for a typed instance (each
// of its service rows is refused at npm), so this row is the one that proves the plan's own text,
// and the one that fails if the redaction is taken away.
const signedRelease = (key, version = "0.1.0") => {
  const root = tempDir("vbcdx-echo-rel-");
  const files = {};
  for (const name of ["vbcdx-sidecar", "vbcdx-svc"]) {
    const rel = `@vbcdx/sidecar-linux-x64-gnu/bin/${name}`;
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    const body = Buffer.from(`#!/bin/sh\n# ${name} ${version}\n`);
    writeFileSync(join(root, rel), body, { mode: 0o755 });
    files[rel] = createHash("sha256").update(body).digest("hex");
  }
  const sums = Buffer.from(JSON.stringify({ schema: 1, package: "@vbcdx/sidecar", version, files }));
  writeFileSync(join(root, "checksums.json"), sums);
  writeFileSync(join(root, "checksums.json.minisig"), signFile(key, sums, `vbcdx-release @vbcdx/sidecar ${version}`));
  return root;
};

// One fake root for the whole test: remove and doctor read the record the install wrote, and the
// install itself never touches this host.
const echoRoot = fakeSystem(tempDir("vbcdx-echo-sys-"));
const echoDeps = (key) => ({ trustedKeys: [key.pub], platformId: "linux-x64-gnu",
  host: { uid: 0, home: "/root", runtimeDir: null }, sys: echoRoot });

test("a plan names an instance only when the caller did not type it", () => {
  const key = keypair(31);
  const from = signedRelease(key);
  // planInstall reads the instance's record; a fake root keeps that off this host's /root.
  const run = (argv) => runService(parseServiceArgs(["install", "service", "sidecar", "--from", from, "--dry-run", ...argv]), echoDeps(key));
  const head = (text) => text.split("\n")[0];
  for (const argv of [[`--instance=${HEX}`], ["--instance", HEX]]) {
    const { report, kind } = run(argv);
    const text = humanReport(kind, report);
    // The whole line, so the row cannot pass by never reaching the plan.
    assert.equal(head(text), `Planned install service sidecar 0.1.0 (linux-x64-gnu, system) as instance ${NOT_SHOWN}`, argv.join(" "));
    assert.ok(!text.includes(HEX), text);
    // The paths the plan embeds it in say the same thing.
    assert.ok(text.includes(`  dir 0700 vbcdx:vbcdx /var/lib/vbcdx/${NOT_SHOWN}`), text);
    assert.ok(text.includes(`  listen unix:/run/vbcdx/${NOT_SHOWN}.sock`), text);
    assert.ok(text.includes(`/etc/systemd/system/vbcdx-sidecar-${NOT_SHOWN}.service`), text);
    // --json is the same answer, at every depth: the field says the value was not shown, and a
    // consumer that parses it gets that sentence rather than a value it could mistake for the one
    // it typed. The report the installer works from still names the instance.
    const shown = shownReport(report, HEX);
    assert.equal(shown.instance, NOT_SHOWN);
    assert.ok(!JSON.stringify(shown).includes(HEX), JSON.stringify(shown));
    assert.equal(report.instance, HEX);
    assert.equal(report.unit.name, `vbcdx-sidecar-${HEX}.service`);
  }
  // Not typed: the flag naming the default, and no flag at all. Both still name it.
  for (const argv of [["--instance=default"], []]) {
    const { report, kind } = run(argv);
    const text = humanReport(kind, report);
    assert.equal(head(text), "Planned install service sidecar 0.1.0 (linux-x64-gnu, system) as instance default", argv.join(" "));
    assert.ok(text.includes("/var/lib/vbcdx/default"), text);
  }
});

// The same answer for every installable service: each profile writes its own unit text, and three
// of them name their state dir with their own prefix (StateDirectory=vbcdx-control/<i>,
// vbcdx-dispatch/<i>, vbcdx-keyhole/<i>). A sidecar-only row cannot see a per-profile shape.
test("every installable service withholds a typed instance in the human plan and in --json", () => {
  const release = { version: "0.1.0", package: "@vbcdx/sidecar", platform: "linux-x64-gnu",
    signature: { keyId: "1F1F1F1F1F1F1F1F", trustedComment: "vbcdx-release @vbcdx/sidecar 0.1.0" },
    binaries: [{ name: "vbcdx-svc", sha256: "0".repeat(64), path: "/rel/vbcdx-svc", bytes: Buffer.alloc(0) }] };
  const host = { uid: 0, home: "/root", runtimeDir: null };
  const dispatch = parseDispatch({ linkListen: "127.0.0.1:7444", controlUrl: "https://control.example:8443",
    publicUrl: "https://dispatch.example" }, true);
  const keyhole = parseKeyhole({ linkListen: "127.0.0.1:7444", controlUrl: "https://control.example:8443",
    publicUrl: "https://keyhole.example", controlCa: "/etc/ssl/control-ca.pem" }, true);
  for (const service of Object.keys(PROFILES)) {
    const plan = buildPlan({ service, instance: HEX, release, serviceManager: "systemd", listen: null, start: false, host,
      dispatch: service === "dispatch-server" ? dispatch : null, keyhole: service === "keyhole-server" ? keyhole : null });
    const text = humanPlan(plan);
    assert.ok(!text.includes(HEX), `${service}: ${text}`);
    const shown = shownReport({ dryRun: true, ...plan }, HEX);
    assert.ok(!JSON.stringify(shown).includes(HEX), `${service}: ${JSON.stringify(shown)}`);
    // The unit's own StateDirectory names the profile's state root, then the instance.
    const state = PROFILES[service].stateRoot.split("/").pop();
    assert.ok(shown.unit.text.includes(`StateDirectory=${state}/${NOT_SHOWN}`), `${service}: ${shown.unit.text}`);
    // The plan the installer works from still names it.
    assert.ok(plan.unit.text.includes(`StateDirectory=${state}/${HEX}`), service);
    assert.equal(plan.instance, HEX);
  }
});

// The other commands that name the instance: a real install in the fake root, then remove and
// doctor over it, human and --json.
test("remove and doctor say the same about a typed instance, and keep the default's name", () => {
  const key = keypair(31);
  const from = signedRelease(key);
  const run = (argv) => runService(parseServiceArgs(argv), echoDeps(key));
  const head = (text) => text.split("\n")[0];
  run(["install", "service", "sidecar", "--from", from, `--instance=${HEX}`, "--no-start"]);

  const remove = run(["remove", "service", "sidecar", `--instance=${HEX}`, "--dry-run"]);
  assert.equal(remove.kind, "remove");
  const removeText = humanReport(remove.kind, remove.report);
  assert.ok(!removeText.includes(HEX), removeText);
  assert.ok(removeText.includes(`delete /etc/vbcdx/${NOT_SHOWN}/sidecar.toml`), removeText);
  assert.ok(removeText.includes(`vbcdx-sidecar-${NOT_SHOWN}.service`), removeText);
  assert.ok(!JSON.stringify(shownReport(remove.report, HEX)).includes(HEX));

  const doctor = run(["doctor", "--service", "sidecar", `--instance=${HEX}`]);
  assert.equal(doctor.kind, "doctor");
  const doctorText = humanReport(doctor.kind, doctor.report);
  assert.equal(head(doctorText), `doctor sidecar (${NOT_SHOWN}, 0.1.0): problems found`);
  assert.ok(!doctorText.includes(HEX), doctorText);
  assert.ok(doctorText.includes(`/var/lib/vbcdx/${NOT_SHOWN}`), doctorText);
  assert.ok(!JSON.stringify(shownReport(doctor.report, HEX)).includes(HEX));

  // The path a user runs because something is already wrong: an interrupted install leaves its
  // files without a record, so doctor reports the partial state. That branch quotes the instance
  // it looked for (`no sidecar instance "<i>" is recorded`), in the human form and in --json.
  const partial = fakeSystem(tempDir("vbcdx-echo-partial-"));
  const partialRun = (argv) => runService(parseServiceArgs(argv), { ...echoDeps(key), sys: partial });
  partialRun(["install", "service", "sidecar", "--from", from, `--instance=${HEX}`, "--no-start"]);
  rmSync(partial.path(join("root", ".vbcdx", "manifests", "installation.json")));
  const broken = partialRun(["doctor", "--service", "sidecar", `--instance=${HEX}`]);
  const brokenText = humanReport(broken.kind, broken.report);
  assert.equal(head(brokenText), `doctor sidecar (${NOT_SHOWN}, not installed): problems found`);
  assert.ok(!brokenText.includes(HEX), brokenText);
  assert.ok(brokenText.includes(`no sidecar instance "${NOT_SHOWN}" is recorded`), brokenText);
  assert.ok(!JSON.stringify(shownReport(broken.report, HEX)).includes(HEX), JSON.stringify(shownReport(broken.report, HEX)));

  // The default instance was not typed: both commands name it, and the paths carry it.
  run(["install", "service", "sidecar", "--from", from, "--no-start"]);
  const plain = run(["doctor", "--service", "sidecar", "--instance=default"]);
  assert.match(head(humanReport(plain.kind, plain.report)), /^doctor sidecar \(default, 0\.1\.0\): problems found$/);
});

test("usage errors still name the option, the word or the position, and exit 2", () => {
  const { home, run } = sandbox();
  try {
    const want = [
      [["install", "service", "sidecar", `--bogus=${C}`], /error: Unknown or misplaced option: --bogus\.$/m],
      [["install", "service", "sidecar", "--dry-run", "extra"], /error: Unexpected argument \(position 5\)\.$/m],
      [["remove", "service", "sidecar", "x"], /error: Unexpected argument \(position 4\)\.$/m],
      [["doctor", "--service", "sidecar", "x"], /error: Unexpected argument \(position 4\)\.$/m],
      [["service", "sidecar", "status", "x"], /error: Unexpected argument \(position 4\)\.$/m],
      [["install", "tool", "a", "b", "--harness=claude"], /error: Unexpected argument \(position 4\)\.$/m],
      [["install", "service", "sidecr"], /error: Unknown service: sidecr\.$/m],
      [["install", "service", C], new RegExp(`error: Unknown service: ${NOT_SHOWN}\\.$`, "m")],
      [["list", `--profile=${C}`, "--harness=claude"], /error: Unknown or malformed option: --profile\.$/m],
      [["list", "--harness=vim"], /error: Unsupported --harness: vim\.$/m],
      [["bogus"], /error: Unknown command: bogus\.$/m],
      [["config", "service", "--instance=x"], /\(not --instance before it\)\.$/m],
      [["service", "sidecar", "frob"], /error: service sidecar needs one of: status/m],
    ];
    for (const [argv, re] of want) {
      const r = run("vbcdx.js", argv);
      assert.equal(r.status, 2, `${argv.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, re, argv.join(" "));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an error raised after parsing names the argument's position, not its value", () => {
  const { home, run } = sandbox();
  try {
    const r = run("vbcdx.js", ["install", "agent", "code-agent", "--harness=claude", `--lock=/abs/${C}.json`, "--dry-run"]);
    assert.notEqual(r.status, 0);
    assert.ok(!r.stderr.includes(C), r.stderr);
    assert.match(r.stderr, /<argument 5>/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The instance is name-shaped by definition (1-32 of a-z, 0-9, -), so redactTyped's word rule
// would quote it in an error. remove, doctor and the downgrade refusal all quote it in their own
// message; a service command's error withholds it the same way its report does.
test("a service error withholds a name-shaped instance, not just a hex one", () => {
  const { home, run } = sandbox();
  try {
    for (const argv of [["remove", "service", "sidecar", "--instance=mysecret9", "--dry-run"],
      ["doctor", "--service", "sidecar", "--instance=mysecret9"]]) {
      const r = run("vbcdx.js", argv);
      assert.notEqual(r.status, 0, argv.join(" "));
      assert.ok(!(r.stdout + r.stderr).includes("mysecret9"), r.stderr);
      assert.match(r.stderr, /No sidecar instance "<not shown>" is installed/, argv.join(" "));
    }
    // `config service` is a service command whose parser leaves --instance in passthrough, so the
    // error handler reads it from there: a name-shaped value is withheld like any other command's.
    for (const argv of [["config", "service", "sidecar", "--instance=mysecret9", "status"],
      ["config", "service", "sidecar", "--instance", "mysecret9", "status"],
      ["config", "service", "keyhole", "--instance=mysecret9", "status"]]) {
      const r = run("vbcdx.js", argv);
      assert.notEqual(r.status, 0, argv.join(" "));
      assert.ok(!(r.stdout + r.stderr).includes("mysecret9"), r.stderr);
      assert.match(r.stderr, /No sidecar instance "<not shown>" is installed/, argv.join(" "));
    }
    // A value that is not name-shaped keeps the backstop's marker: its position, not <not shown>.
    // That is what these three printed before the extraction, and it stays.
    for (const [argv, marker] of [
      [["config", "service", "sidecar", `--instance=${HEX}`, "status"], "<argument 4>"],
      [["config", "service", "sidecar", "--instance", HEX, "status"], "<argument 5>"],
      [["config", "service", "keyhole", `--instance=${HEX}`, "status"], "<argument 4>"]]) {
      const r = run("vbcdx.js", argv);
      assert.notEqual(r.status, 0, argv.join(" "));
      assert.ok(!(r.stdout + r.stderr).includes(HEX), r.stderr);
      assert.ok(r.stderr.includes(`No sidecar instance "${marker}" is installed`), r.stderr);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The record a `--service none` install leaves has no unit, so the service action's error quotes
// the instance after the service word. Nothing else can reach that record here (a real install
// needs a signed release the CLI trusts), so the test runs the two steps bin/vbcdx.js runs on a
// service-command error over the message the real serviceAction throws.
test("a record installed with --service none withholds its instance in the service error", () => {
  const key = keypair(31);
  const from = signedRelease(key);
  const sys = fakeSystem(tempDir("vbcdx-echo-none-"));
  const run = (argv) => runService(parseServiceArgs(argv), { ...echoDeps(key), sys });
  run(["install", "service", "sidecar", "--from", from, "--instance=mysecret9", "--service", "none", "--no-start"]);
  const argv = ["service", "sidecar", "status", "--instance=mysecret9"];
  assert.throws(() => run(argv), (e) => {
    const printed = redactTyped(redactInstance(e.message, "mysecret9"), argv);
    assert.equal(printed, `sidecar "${NOT_SHOWN}" was installed with --service none: run it in the foreground.`);
    assert.ok(!printed.includes("mysecret9"), printed);
    return true;
  });
});

// The parsers on their own, without the CLI's redaction: each parser message must be safe by
// itself, so a parser change can't lean on the backstop.
test("the parsers' own messages never quote a value", async () => {
  const { parseVbcdxArgs } = await import("../src/install/args.js");
  const { parseServiceArgs } = await import("../src/service/args.js");
  const { parseInitArgs } = await import("../src/cli/args.js");
  const svc = [
    ["install", "service", "sidecar", `--bogus=${C}`], ["install", "service", "sidecar", `--${C}`], ["install", "service", "sidecar", C],
    ["install", "service", C], ["remove", "service", "sidecar", C], ["remove", "service", C], ["remove", "service", "sidecar", `--${C}=x`],
    ["list", "services", `--${C}`], ["doctor", "--service", "sidecar", C], ["doctor", "--service", C], ["service", C, "status"],
    ["service", C, "frob"], ["service", "sidecar", "status", C], ["service", "sidecar", C], ["config", "service", `--${C}`],
    ["config", "service", `--instance=${C}`], ["config", "service", C],
  ];
  const harness = [
    [C], ["install", "agent", C, "--harness=claude"], ["install", "agent", `a,${C}`, "--harness=claude"], ["install", C, "x", "--harness=claude"],
    ["install", "tool", "x", C, "--harness=claude"], ["list", `--bogus=${C}`, "--harness=claude"], ["list", `--${C}`, "--harness=claude"],
    ["list", `--harness=${C}`], ["list", "--harness=claude", `--scope=${C}`], ["packs", `--${C}=x`],
  ];
  const init = [
    ["--harness=claude", "--env=/c", `--bogus=${C}`], ["--harness=claude", "--env=/c", C], [`--harness=${C}`, "--env=/c"],
    ["--harness=claude", "--env=/c", `--scope=${C}`], ["--harness=claude", "--env=/c", `--agents=a,${C}`], ["--harness=claude", "--env=/c", `--${C}`],
  ];
  const leaks = [];
  const check = (what, fn) => {
    try {
      fn();
      leaks.push(`${what}: parsed without an error`);
    } catch (e) {
      if (String(e.message).includes(C) || String(e.message).includes(HEX)) leaks.push(`${what}: ${e.message}`);
      if (e.code !== 2) leaks.push(`${what}: exit ${e.code}`);
    }
  };
  for (const v of [HEX]) {
    svc.push(["install", "service", v], ["install", "service", "sidecar", `--${v}`], ["service", v, "frob"], ["config", "service", `--${v}`]);
    harness.push([v], ["list", `--${v}`, "--harness=claude"], ["list", `--harness=${v}`]);
    init.push(["--harness=claude", "--env=/c", `--${v}`], [`--harness=${v}`, "--env=/c"]);
  }
  for (const a of svc) check(a.join(" "), () => parseServiceArgs(a));
  for (const a of harness) check(a.join(" "), () => parseVbcdxArgs(a));
  for (const a of init) check(`init ${a.join(" ")}`, () => parseInitArgs(a));
  assert.deepEqual(leaks, []);
});

// The call sites that quote a typed name or path, on their own, without the CLI's redaction: each
// must quote it only as typed, or by the shown rules, never transformed (resolved, JSON-escaped,
// joined into a path), so the backstop isn't what keeps the value out.
test("the call sites quote a typed name or path only as typed, never transformed", async () => {
  const { installAgent, installSkill, remove } = await import("../src/install/commands.js");
  const { locatePackageDir } = await import("../src/install/locate.js");
  const { resolveContext } = await import("../src/install/context.js");
  const { loadCatalog, setActiveCatalog } = await import("../src/packs/catalog.js");
  const { FIXTURE_PACK_DIR } = await import("./helpers/fixture-pack.js");
  const home = mkdtempSync(join(tmpdir(), "vbcdx-sites-"));
  try {
    // A loaded pack, so install skill reaches its "Unknown skill" error rather than "no pack".
    setActiveCatalog(loadCatalog([FIXTURE_PACK_DIR], { cwd: home, home }));
    mkdirSync(join(home, ".claude"));
    const ctx = resolveContext({ harness: "claude", scope: "user", envPath: null, home, cwd: home, env: {} });
    const quoted = 'SECRET9TILDE"Q\\Z'; // JSON.stringify rewrites it
    const slashed = "./SECRET-SLASH-9X/"; // resolve() and a path join rewrite it
    const message = (fn) => {
      try {
        fn();
      } catch (e) {
        return String(e.message);
      }
      return "(no error)";
    };
    const rows = [
      ["install skill <quoted>", message(() => installSkill(ctx, quoted, { dryRun: true })), "SECRET9TILDE"],
      ["install agent <hex piece>", message(() => installAgent(ctx, ["code-agent", HEX], { dryRun: true })), HEX], // passes isSafeId
      ["remove tool <quoted>", message(() => remove(ctx, "tool", quoted)), "SECRET9TILDE"],
      ["remove skill <slashed>", message(() => remove(ctx, "skill", slashed)), "SECRET-SLASH-9X"],
      ["remove skill <hex>", message(() => remove(ctx, "skill", HEX)), HEX], // a valid skill name, but all hex
      ["locate <non-name>", message(() => locatePackageDir('SECRET9TILDE"QZ', { cwd: home, home })), "SECRET9TILDE"],
    ];
    for (const [what, text, core] of rows) assert.ok(text !== "(no error)" && !text.includes(core), `${what}: ${text}`);
    assert.match(rows[0][1], /^Unknown skill <not shown>\. Available: /);
    assert.match(rows[1][1], /^Unknown agent ID in selection: <not shown> /);
    assert.match(rows[3][1], /is not recorded as installed\.$/);
    // A path is quoted exactly as typed, never as the directory it resolves to.
    assert.equal(message(() => locatePackageDir(slashed, { cwd: home, home })), `No package directory at ${slashed}.`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the shown rules: name-shaped words and option names only", () => {
  for (const ok of ["sidecar", "x", "keyhole-server", "x".repeat(32), "a1-g"]) assert.equal(word(ok), ok);
  // A lowercase hex token or key passes the shape rules, so all-hex is never a name (vbcdx-core's rule).
  for (const bad of ["", "Sidecar", "1abc", "a_b", "-a", "x".repeat(33), C, "a b", "a\u001b[31m", undefined, null, 7,
    HEX, "deadbeef", "cafe"]) {
    assert.equal(word(bad), null, String(bad));
    assert.equal(shownWord(bad), NOT_SHOWN);
  }
  assert.equal(shownOption("--listen"), "--listen");
  assert.equal(shownOption(`--listen=${C}`), "--listen");
  assert.equal(shownOption(`--${C}`), NOT_SHOWN);
  assert.equal(shownOption(`--${C}=x`), NOT_SHOWN);
  assert.equal(shownOption("-x"), NOT_SHOWN);
  assert.equal(shownOption(undefined), NOT_SHOWN);
});

test("redactTyped replaces each typed value that isn't name-shaped, and keeps the rest", () => {
  const argv = ["install", "service", "sidecar", `--from=/srv/${C}`, "--version", "1.2.3", "--instance", "blue", `--${C}`, "shorty"];
  assert.equal(redactTyped(`no release at /srv/${C}/checksums.json`, argv), "no release at <argument 4>/checksums.json");
  assert.equal(redactTyped(`unknown ${C}`, argv), "unknown <argument 9>");
  // Name-shaped words, versions, scoped package names and short values are kept: they aren't
  // plausible secrets. A path is not kept.
  assert.equal(redactTyped("instance blue, version 1.2.3, shorty", argv), "instance blue, version 1.2.3, shorty");
  // A version of the redaction length is kept by the version rule itself, not by the length rule.
  assert.equal(redactTyped("no 0.1.0-dev.7 release", ["--version", "0.1.0-dev.7"]), "no 0.1.0-dev.7 release");
  assert.equal(redactTyped("@example/tracker-plugin is not in /srv/locks/a.json", ["@example/tracker-plugin", "--lock=/srv/locks/a.json"]),
    "@example/tracker-plugin is not in <argument 2>");
  assert.equal(redactTyped(`@x/${C}`, [`@x/${C}`]), "<argument 1>"); // not npm's lowercase name rule
  // The longest value is replaced first, so a value inside another is still covered.
  // (The shorter one comes first in argv, so an unsorted pass would label the path as argument 1.)
  assert.equal(redactTyped("/srv/SECRETVALUE123 and SECRETVALUE123", ["SECRETVALUE123", "--a=/srv/SECRETVALUE123"]),
    "<argument 2> and <argument 1>");
  // A lowercase hex value is redacted too: it is name-shaped, but all-hex.
  assert.equal(redactTyped(`no lock at ${HEX}`, [`--lock=${HEX}`]), "no lock at <argument 1>");
  // What the code may turn a typed value into is redacted too, each form by itself:
  const cwd = "/work/dir", home = "/home/u";
  const q = 'SECRET9TILDE"Q\\Z';
  assert.equal(redactTyped(`Unknown skill ${JSON.stringify(q)}.`, [q], { cwd, home }), 'Unknown skill "<argument 1>".'); // JSON-escaped
  assert.equal(redactTyped("no skill SECRET-SLASH-9X here", ["SECRET-SLASH-9X/"], { cwd, home }), "no skill <argument 1> here"); // trailing "/" dropped (resolve() would add the cwd)
  assert.equal(redactTyped("no dir /work/dir/SECRET-SLASH-9X/a", ["./SECRET-SLASH-9X/"], { cwd, home }), "no dir <argument 1>/a"); // resolve(cwd, v)
  assert.equal(redactTyped("no dir /home/u/SECRET9TILDE", ["--lock=~/SECRET9TILDE"], { cwd, home }), "no dir <argument 1>"); // ~ expanded (resolve() keeps the ~)
  assert.equal(redactTyped("no dir /work/dir/~/SECRET9TILDE", ["--lock=~/SECRET9TILDE"], { cwd, home }), "no dir <argument 1>"); // ~ resolved literally
  // A comma list reaches errors one piece at a time, so each piece is redacted on its own.
  assert.equal(redactTyped(`unknown ${HEX} here`, [`code-agent,${HEX}`], { cwd, home }), "unknown <argument 1> here");
  // A variant shorter than the redaction length is kept, as any short value is ("abcdefg/" → "abcdefg").
  assert.equal(redactTyped("no skill abcdefg here", ["abcdefg/"], { cwd, home }), "no skill abcdefg here");
  // A space-form value is redacted where it appears.
  assert.equal(redactTyped(`token file /home/u/${C} unreadable`, ["--enroll-token-file", `/home/u/${C}`]), "token file <argument 2> unreadable");
});

// The same rule for the inputs an earlier version took credentials from. None is read any more:
// each is refused or reported by the name of the key, the field or the path, so a value in it (a
// token, a file path inside a credentials map, a header, a file's content) never comes back.
const FIXTURE_TOOL_DIR = join(ROOT, "test", "fixtures", "tool-package");

for (const [value, core] of SHAPES) {
  test(`no refusal or report about an old credential input echoes a value from it (${JSON.stringify(value)})`, () => {
    const { home, run } = sandbox();
    try {
      // A value as it would sit in a JSON or env file; the path shapes are used as a file name's stem too.
      const inJson = JSON.stringify(value).slice(1, -1);
      const rows = [];
      const row = (label, argv, { status, names, bin = "vbcdx.js" }) => rows.push({ label, argv, status, names, bin });
      const cfgWith = (name, lines) => {
        const p = join(home, name);
        writeFileSync(p, `VBCDX_AGENTS_BASE_DIR=${home}/state\nVBCDX_AGENTS_CLAUDE_CONFIG_DIR=${home}/.claude\n${lines.join("\n")}\n`);
        return p;
      };

      // N1: per-role credential keys in the configuration file.
      const n1 = cfgWith("n1.env", [`VBCDX_AGENTS_USER_CODE_AGENT='${value}'`, `VBCDX_AGENTS_TOKEN_CODE_AGENT__FORGEJO='${value}'`, `VBCDX_AGENTS_PASSWORD_CODE_AGENT='${value}'`]);
      const n1Names = ["VBCDX_AGENTS_USER_CODE_AGENT", "VBCDX_AGENTS_TOKEN_CODE_AGENT__FORGEJO", "VBCDX_AGENTS_PASSWORD_CODE_AGENT"];
      row("N1 install agent", ["install", "agent", "code-agent", "--harness=claude", `--env=${n1}`, `--pack=${FIXTURE_PACK_DIR}`], { status: 2, names: n1Names });
      row("N1 doctor", ["doctor", "--harness=claude", `--env=${n1}`], { status: 2, names: n1Names });
      row("N1 init", ["init", "--harness=claude", `--env=${n1}`, `--pack=${FIXTURE_PACK_DIR}`, "--agents=code-agent"], { status: 2, names: n1Names, bin: "vbcdx-dev-agents.js" });

      // N2: credential fields in the integrations file.
      const side = join(home, "n2");
      mkdirSync(side);
      chmodSync(side, 0o755); // the file is read only from a directory others cannot write to, whatever the umask
      const manifest = (service) => {
        const p = join(side, `${service}.json`);
        writeFileSync(p, JSON.stringify({ schema_version: 1, service, contract: "example.tracker/1", package_version: "1.0.0", tools: [] }));
        return p;
      };
      const integ = join(side, "integrations.json");
      writeFileSync(integ, `{"schema_version":1,"services":{` +
        `"tracker":{"server_name":"tracker","manifest_file":${JSON.stringify(manifest("tracker"))},"credentials":{"code-agent":"/abs/${inJson}.env"},"headers":{"Authorization":"Bearer ${inJson}"}},` +
        `"gateway":{"server_name":"gateway","manifest_file":${JSON.stringify(manifest("gateway"))},"transport":"http","url":"https://gw.example/${inJson.replace(/[^A-Za-z0-9-]/g, "")}","roles":["code-agent"],"allow_cleartext":true},` +
        // Hermes git, which is not in this release: the value sits in the git host's address and in a role's mode.
        `"carrier":{"server_name":"carrier","manifest_file":${JSON.stringify(manifest("carrier"))},"transport":"http","url":"https://gw.example/${inJson.replace(/[^A-Za-z0-9-]/g, "")}","roles":["code-agent"],` +
        `"git_url":"https://git.example/${inJson}","git_roles":{"code-agent":"${inJson}"}}}}`);
      chmodSync(integ, 0o600);
      const n2 = cfgWith("n2.env", [`VBCDX_AGENTS_INTEGRATIONS_FILE=${integ}`]);
      const n2Names = ["tracker.credentials", "tracker.headers", "gateway.allow_cleartext", "gateway.transport", "gateway.url", "gateway.roles",
        "Hermes git isn't in this release", "carrier.transport", "carrier.url", "carrier.roles", "carrier.git_url", "carrier.git_roles"];
      row("N2 install agent", ["install", "agent", "code-agent", "--harness=claude", `--env=${n2}`, `--pack=${FIXTURE_PACK_DIR}`], { status: 2, names: n2Names });
      row("N2 init", ["init", "--harness=claude", `--env=${n2}`, `--pack=${FIXTURE_PACK_DIR}`, "--agents=code-agent"], { status: 2, names: n2Names, bin: "vbcdx-dev-agents.js" });

      // N3: a tool package that asks for a key. The value sits where a declaration could carry one.
      const pkg = join(home, "keyed-tool");
      mkdirSync(join(pkg, "bin"), { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@example/keyed-tool", version: "1.0.0", bin: { "keyed-tool": "bin/keyed-tool.js" } }));
      writeFileSync(join(pkg, "bin", "keyed-tool.js"), "");
      writeFileSync(join(pkg, "vbcdx.json"), `{"schema_version":1,"server_name":"keyed-tool","stdio":{"bin":"keyed-tool","args":["mcp"]},` +
        `"env":[{"name":"KEYED_TOOL_TOKEN","description":"The token.","kind":"credential","required":true}],` +
        `"credential_file":{"argument":"${inJson}"},"manifest":{"args":["manifest"]}}`);
      row("N3 install tool", ["install", "tool", "./keyed-tool", "--harness=claude"], { status: 2, names: ["credential_file is no longer supported", 'env[0].kind is "credential"'] });

      // N4: credential files left on disk. The value is the files' content.
      const creds = join(home, ".vbcdx", "credentials");
      mkdirSync(join(creds, "code-agent"), { recursive: true });
      const left = [join(creds, "code-agent.env"), join(creds, "code-agent", "forgejo.env")];
      for (const f of left) writeFileSync(f, `VBCDX_AGENTS_ROLE=${value}\nVBCDX_AGENTS_TOKEN=${value}\n`);
      row("N4 doctor", ["doctor", "--harness=claude"], { status: 5, names: left });
      row("N4 doctor --json", ["doctor", "--harness=claude", "--json"], { status: 5, names: left });
      row("N4 install agent", ["install", "agent", "code-agent", "--harness=claude", `--pack=${FIXTURE_PACK_DIR}`, "--dry-run"], { status: 0, names: left });

      const leaks = [];
      for (const r of rows) {
        const out = run(r.bin, r.argv);
        const text = (out.stdout || "") + (out.stderr || "");
        assert.equal(out.status, r.status, `${r.label}: ${text}`);
        // The refusal does its job: it names every key, field or path there is to act on...
        for (const name of r.names) assert.ok(text.includes(name), `${r.label} names ${name}: ${text}`);
        // ...and nothing a value was made of.
        if (text.includes(core)) leaks.push(`${r.label}: ${text.trim().split("\n").find((l) => l.includes(core))}`);
      }
      assert.deepEqual(leaks, []);
      // The files an earlier version left were not touched by any of it.
      for (const f of left) assert.equal(readFileSync(f, "utf8"), `VBCDX_AGENTS_ROLE=${value}\nVBCDX_AGENTS_TOKEN=${value}\n`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
