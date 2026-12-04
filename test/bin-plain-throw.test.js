// The error paths that never see a well-formed `Error`: a rejection that is not an
// `InstallerError` and carries no `.message`, and one that carries no `.stack`. Each of those has a
// fallback (`: String(e)`, `: []`) that only such a value can reach, and scripts/fixtures/
// package-json-missing.cjs cannot reach one: it throws a real ENOENT, which has both.
//
// The child fixture (scripts/fixtures/plain-string-throw.cjs, `node --require`, children only)
// makes exactly one `readFileSync` fail with a plain string, so the rejection has neither field
// and the entrypoint's own code produces the line, the frames and the exit code.
//
// Arms covered here, read from the raw V8 ranges at 491280508 (they move with the code — re-read
// them rather than trusting this list):
//   bin/vbcdx.js:149            `: String(e)` in errorLines: `error: <value>`, exit 4
//   bin/vbcdx.js:434            `: []` for the frames: one `fatal:` line, no frames, exit 1
//   bin/vbcdx.js:435            `: String(e)` in the fatal line: `fatal: <value>`
//   bin/vbcdx-dev-agents.js:36  `: String(e)` in errorLines, the deprecated entrypoint
//   bin/vbcdx-dev-agents.js:125 `: []` for the frames, the deprecated entrypoint
//   bin/vbcdx-dev-agents.js:126 `: String(err)` in the fatal line, the deprecated entrypoint
//   bin/a2a-server.js:27        `: String(err)` in the pack-load catch: the plain string itself
//
// bin/a2a-server.js:27 is the third entrypoint's catch. The three reads the report tried against
// the pack's own files (its package.json, its vbcdx-pack.json, a role.json) are wrapped by readText
// (src/packs/load.js:265-269), which throws an InstallerError carrying a message. The skill
// catalogue's reads are not: src/skills/catalogue.js:81,89 call bare `readFileSync`, and
// `loadCatalog` (src/packs/catalog.js:126) has no try around `buildCatalog`, so the plain string
// itself is the catch's value there, which is what `: String(err)` is for. Both are spawned below.
//
// One spawn per reachable side, not one per entrypoint: a caught command returns a code and a
// rejection reaches `.then`'s second argument, so `errorLines` and the crash handler cannot both
// run in one process. Hence `bin/vbcdx.js` twice, on two different commands.
//
// `errorLines` is reached through `packageVersion()` inside the command's try
// (src/install/commands.js:37); the crash handlers through `--version` (bin/vbcdx.js:306,
// bin/vbcdx-dev-agents.js:87), which is the one command that reads package.json outside a
// try/catch. The deprecated entrypoint's `errorLines` runs the same `init()` under its own catch
// (bin/vbcdx-dev-agents.js:103), and the first unguarded read on that path is the Hermes web-search
// plugin asset (src/renderers/hermes.js:102,107) — a shipped file, read with no wrapper.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers/temp-dir.js";

// Real path: Node reports the URL a module was loaded from with symlinks resolved.
const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));
const PRELOAD = join(ROOT, "scripts", "fixtures", "plain-string-throw.cjs");
const PACK = realpathSync(join(ROOT, "test", "fixtures", "agent-pack"));

// A plain string: no `.message`, no `.stack`, and nothing that would be redacted as a typed value.
const VALUE = "a plain string, not an Error";
const DEPRECATED = "note: `vbcdx-dev-agents init` is deprecated";

// A child in a private home, with the harness roots and the Hermes search gateway an `init` needs,
// and the one read the fixture intercepts named by absolute path.
function run(bin, watch, argsFor, extraEnv = {}) {
  const home = tempDir("vbcdx-plain-throw-");
  mkdirSync(join(home, ".claude"));
  const cfg = join(home, "cfg.env");
  writeFileSync(cfg, [
    `VBCDX_AGENTS_BASE_DIR=${home}/state`,
    `VBCDX_AGENTS_CLAUDE_CONFIG_DIR=${home}/.claude`,
    `VBCDX_AGENTS_HERMES_HOME=${home}/.hermes`,
    "VBCDX_AGENTS_HERMES_BASE_URL=https://llm.example/v1",
    "VBCDX_AGENTS_HERMES_MODEL=example-model",
    "VBCDX_AGENTS_HERMES_WEB_SEARCH_URL=https://llm.example.com",
    "VBCDX_AGENTS_HERMES_WEB_SEARCH_TOOL=example-search",
  ].join("\n") + "\n");
  const r = spawnSync(process.execPath, ["--require", PRELOAD, join(ROOT, "bin", bin), ...argsFor({ home, cfg })], {
    encoding: "utf8",
    timeout: 30000,
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: home,
      XDG_RUNTIME_DIR: home,
      NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
      VBCDX_TEST_PLAIN_THROW_PATH: watch,
      VBCDX_TEST_PLAIN_THROW_VALUE: VALUE,
      ...extraEnv,
    },
  });
  return { r, home };
}

// The frame arm (`: []`) and the message arm (`: String(e)`) are two arms of one line's handler,
// so one child takes both: nothing follows the fatal line, and the handler did not throw.
for (const bin of ["vbcdx.js", "vbcdx-dev-agents.js"]) {
  test(`${bin} --version: a rejection with no message and no stack is one fatal line, exit 1`, () => {
    const { r } = run(bin, join(ROOT, "package.json"), () => ["--version"]);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.signal, null);
    assert.equal(r.stdout, "");
    assert.equal(r.stderr, `fatal: ${VALUE}\n`, r.stderr);
    // One line: no frames were printed, and Node's own report for a rejection nobody handled
    // (which is what an unguarded `e.stack.split` inside the handler would produce) is absent.
    assert.doesNotMatch(r.stderr, /\n\s+at /, r.stderr);
    assert.doesNotMatch(r.stderr, /undefined|TypeError|^Node\.js v|UnhandledPromiseRejection|^Error:/m, r.stderr);
  });
}

test("vbcdx install skill: a rejection with no message is error: <value> and exit 4, not error: undefined", () => {
  const { r } = run("vbcdx.js", join(ROOT, "package.json"), () => [
    "install", "skill", "writing-notes-example", "--harness=claude", `--pack=${PACK}`,
  ]);
  assert.equal(r.status, 4, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, `error: ${VALUE}\n`, r.stderr);
  assert.doesNotMatch(r.stderr, /undefined/, r.stderr);
});

test("vbcdx-dev-agents init: a rejection with no message is error: <value> and exit 4, not error: undefined", () => {
  const { r } = run("vbcdx-dev-agents.js", join(ROOT, "assets", "hermes", "plugins", "web-litellm-search", "__init__.py"), ({ cfg }) => [
    "init", "--harness=hermes", `--env=${cfg}`, "--agents=pm-agent", `--pack=${PACK}`,
  ]);
  assert.equal(r.status, 4, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, "");
  // The deprecation note is the entrypoint's own, printed before the try; the error line is the arm
  // and it is the whole report — nothing was planned or written.
  const lines = r.stderr.replace(/\n$/, "").split("\n");
  assert.equal(lines.length, 2, r.stderr);
  assert.ok(lines[0].startsWith(DEPRECATED), r.stderr);
  assert.equal(lines[1], `error: ${VALUE}`, r.stderr);
});

// The pack-load catch, through the wrapped read: the plain string is thrown from the read of the
// pack's own package.json, and the observable line is the loader's wrapper, because `readText`
// caught it and named the field. It takes the catch with an InstallerError, i.e. the first arm.
test("a2a-server: a pack whose package.json cannot be read is one a2a-cards line, exit 2", () => {
  const { r } = run("a2a-server.js", join(PACK, "package.json"), () => [], { VBCDX_A2A_PACKS: PACK });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, "");
  // `read error` is readText's marker for a throw with no `.code`, i.e. this fixture's value.
  assert.equal(
    r.stderr,
    `a2a-cards: cannot load the agent packs: Invalid agent pack ${join(PACK, "vbcdx-pack.json")}:\n  package.json is missing or unreadable (read error).\n`,
    r.stderr,
  );
  assert.doesNotMatch(r.stderr, new RegExp(VALUE), r.stderr);
});

// The same catch, through the unguarded read: the skill catalogue reads each skill file with a
// bare `readFileSync` (src/skills/catalogue.js:81) and `loadCatalog` returns `buildCatalog(...)`
// without a try (src/packs/catalog.js:126), so the plain string itself reaches the catch. This is
// the arm `: String(err)` exists for: with it, the value is printed as-is.
test("a2a-server: a plain string thrown by the skill catalogue is printed as-is, exit 2", () => {
  const { r } = run("a2a-server.js", join(PACK, "skills", "development", "WRITING-NOTES.MD"), () => [], { VBCDX_A2A_PACKS: PACK });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.signal, null);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, `a2a-cards: cannot load the agent packs: ${VALUE}\n`, r.stderr);
});
