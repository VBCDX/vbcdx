// Test fixture, loaded into spawned entrypoints only, with `node --require`.
//
// It makes one `fs.readFileSync` call fail with a value that is **not an Error**: a plain
// string. That value has no `.message` and no `.stack`, so it is the only shape that reaches
// the fallbacks in `bin/vbcdx.js` (errorLines `: String(e)`, the crash line `: String(e)` and
// the empty frames `: []`) and `bin/vbcdx-dev-agents.js` (the same three).
// scripts/fixtures/package-json-missing.cjs cannot reach any of them: it throws a real ENOENT,
// and an fs error carries both a message and a stack, so every one of those ternaries takes its
// first arm. `bin/a2a-server.js:27` has the same `: String(err)` shape and is reachable: the three
// reads the report tried against the pack's own files are wrapped by readText
// (src/packs/load.js:265-269), but the skill catalogue's reads (src/skills/catalogue.js:81,89) are
// bare, so the value reaches the entrypoint's own fallback.
//
// Why a fixture at all, and why here, is package-json-missing.cjs's argument: the child is the
// real published entrypoint at its real path (a copy under bin/ or src/ merges under its own
// path, and a copy outside the root is dropped by scripts/coverage.mjs measuredPath()), so the
// only thing chosen here is which read fails and what it throws.
//
// One call is intercepted, for one path, with its `utf8` argument exactly. Anything else — a
// different path, a file descriptor or a URL, another argument shape, or a second read of the
// watched path — passes through untouched or throws, so a test cannot quietly depend on a
// second failure. The guards are unconditional on purpose: this file fails loudly rather than
// adapting to how it was loaded.
//
// It lives under scripts/, not test/, for package-json-missing.cjs's reason: `node --test` with
// no arguments discovers every .cjs under test/ and would run this file as a test. scripts/ is
// not a discovery root, it is still syntax-checked by scripts/lint.mjs, and package.json `files`
// does not publish it. Do not move it under test/.
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

// The value thrown. It must be a string, not an Error: the whole point is that it has neither
// `.message` nor `.stack`. An empty string would be indistinguishable from an empty message, so
// it is refused too.
const VALUE = process.env.VBCDX_TEST_PLAIN_THROW_VALUE;
if (typeof VALUE !== "string" || VALUE.trim() === "") {
  throw new Error("plain-string-throw.cjs: VBCDX_TEST_PLAIN_THROW_VALUE is not set");
}

// The one path whose read throws. It is resolved here, so a test that names a path which does
// not exist fails at load instead of passing quietly with nothing to intercept.
const requested = process.env.VBCDX_TEST_PLAIN_THROW_PATH;
if (!requested) throw new Error("plain-string-throw.cjs: VBCDX_TEST_PLAIN_THROW_PATH is not set");
const watched = fs.realpathSync(requested);
if (!fs.statSync(watched).isFile()) {
  throw new Error(`plain-string-throw.cjs: the watched path is not a regular file: ${watched}`);
}

const watchedUrl = pathToFileURL(watched).href;

// A reader names the file it reads either as a path (`join(PACKAGE_ROOT, "package.json")`) or,
// for a shipped asset, as a URL (`new URL("__init__.py", SOURCE)`); both are the same file here,
// and only those two spellings of it are intercepted.
const isWatched = (p) => (typeof p === "string" && p === watched) || (p instanceof URL && p.href === watchedUrl);

const real = fs.readFileSync;
let thrown = 0;

fs.readFileSync = function (p, ...rest) {
  if (!isWatched(p)) return real(p, ...rest);
  if (rest.length !== 1 || rest[0] !== "utf8") {
    throw new Error(`plain-string-throw.cjs: unexpected arguments for ${watched}`);
  }
  if (++thrown > 1) throw new Error(`plain-string-throw.cjs: the read of ${watched} happened twice`);
  throw VALUE;
};
