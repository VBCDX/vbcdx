// Where a user meets a service command: every page the package ships (`package.json`'s `files`,
// which is README.md and docs/*.md) and the first screen (`vbcdx --help`). The sidecar is a
// separate binary, so whether a command it lists is shipped or deferred is a property of the
// build the page points at: `test/fixtures/sidecar-verbs.json` is that build's own `--help`,
// written by `scripts/deferred-verbs.mjs --bin <vbcdx-svc> --write`.
//
// The rule: a surface may name a deferred command only where the marker sits beside that
// command — from its name to the next command on the line, so a marker that belongs to a
// supported neighbour does not cover it — and the page and the first screen must name a sign-in
// path this build supports. A page that advertises a deferred command as usable, or names no
// path, fails here — which is what kept happening while the verb list and the page drifted apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkFixture, readFixture, DEFERRED_MARKER } from "../scripts/deferred-verbs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin", "vbcdx.js");
const FIXTURE = readFixture();

function help() {
  const r = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/**
 * Every page the package ships, from `files` in package.json — not a hand-kept list, so a page
 * added to the pack is scanned without anyone remembering to add it here.
 */
export function shippedPages() {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const pages = [];
  const walk = (path, abs) => {
    if (statSync(abs).isDirectory()) {
      for (const name of readdirSync(abs).sort()) walk(`${path}/${name}`, join(abs, name));
    } else if (path.endsWith(".md")) pages.push(path);
  };
  for (const entry of pkg.files) walk(entry, join(ROOT, entry));
  return pages.sort();
}

/** The surfaces as lines, so the marker can be required beside the command it defers. */
function surfaces() {
  const pages = shippedPages().map((name) => ({ name, lines: readFileSync(join(ROOT, name), "utf8").split("\n") }));
  return [...pages, { name: "vbcdx --help", lines: help().split("\n") }];
}

const byName = (name) => {
  const found = surfaces().find((surface) => surface.name === name);
  assert.ok(found, `no surface named ${name}`);
  return found;
};

/**
 * Every `config service <area> <command…>` a line names, with its offsets, resolved to the
 * longest command the shipped build lists. A placeholder (`<command>`, `…`) names no command.
 *
 * The span ends at the command's own last character, not at whatever the line happens to say
 * after it: `config service sidecar enroll and config service sidecar auth login pw` is two
 * commands, and a marker at the end of that sentence is beside `auth login pw` only. Scanning
 * for the next command starts after the resolved one, so a word the command does not own
 * cannot pull the next command's text into its span.
 */
export function namedCommandSpans(line, known) {
  const out = [];
  const head = /config\s+service\s+([a-z]+)/g;
  for (const match of line.matchAll(head)) {
    const area = match[1];
    const words = [];
    let scan = match.index + match[0].length;
    let resolved = null;
    // One word at a time: remember the longest prefix that is a command the build lists, and
    // where that prefix ends.
    for (;;) {
      const word = /^\s+([a-z][a-z0-9-]*)/.exec(line.slice(scan));
      if (!word) break;
      words.push(word[1]);
      scan += word[0].length;
      const candidate = [area, ...words].join(" ");
      if (known.includes(candidate)) resolved = { command: candidate, end: scan };
    }
    if (resolved) out.push({ command: resolved.command, start: match.index, end: resolved.end });
    else if (words.length) out.push({ command: `${area} ${words.join(" ")}`, start: match.index, end: scan });
  }
  return out;
}

const namedCommands = (line, known) => namedCommandSpans(line, known).map((span) => span.command);

const KNOWN = [...FIXTURE.deferred, ...FIXTURE.supported];

test("the fixture is a build's own command list", () => {
  assert.deepEqual(checkFixture(FIXTURE), []);
  assert.ok(FIXTURE.deferred.length > 0 && FIXTURE.supported.length > 0);
});

test("no page or help names a deferred command as usable", () => {
  const bad = [];
  for (const { name, lines } of surfaces()) {
    lines.forEach((line, i) => {
      const spans = namedCommandSpans(line, KNOWN);
      spans.forEach((span, k) => {
        if (!KNOWN.includes(span.command)) {
          bad.push(`${name}:${i + 1}: names "${span.command}", which the shipped build does not list`);
          return;
        }
        if (!FIXTURE.deferred.includes(span.command)) return;
        // The marker must sit beside the command it defers: between its name and the next
        // command on the line. A marker further along the line belongs to its neighbour.
        const next = spans[k + 1];
        const beside = line.slice(span.end, next ? next.start : line.length);
        if (!beside.includes(DEFERRED_MARKER)) {
          bad.push(`${name}:${i + 1}: names deferred "${span.command}" without the marker beside it`);
        }
      });
    });
  }
  assert.deepEqual(bad, []);
});

test("the page and the first screen name a sign-in path this build supports", () => {
  for (const { name, lines } of [byName("README.md"), byName("vbcdx --help")]) {
    const commands = lines.flatMap((line) => namedCommands(line, KNOWN)).filter((c) => KNOWN.includes(c));
    const supported = commands.filter((c) => FIXTURE.supported.includes(c));
    assert.ok(supported.length > 0, `${name} names no command this build supports`);
    assert.match(lines.join("\n"), /config service sidecar auth login pw/, `${name} does not name the sign-in command`);
  }
  assert.ok(FIXTURE.supported.includes("sidecar auth login pw"), "the sign-in command is deferred in this build");
});

test("the pages describe the marker as the build prints it, naming no release", () => {
  // The shipped `vbcdx-svc` prints `(not supported by this version)` at the end of the line that
  // names the command (its help tree was walked for the fixture; no help line names a release,
  // and the runtime refusal's parenthetical is the only place a release is mentioned). A page
  // that sends a reader looking for a marker line of its own, or for the release, is wrong.
  const describing = shippedPages().filter((page) => readFileSync(join(ROOT, page), "utf8").includes(DEFERRED_MARKER));
  assert.ok(describing.includes("README.md") && describing.includes("docs/sidecar.md"), "the pages that describe the marker are scanned");
  for (const page of describing) {
    // Wrapped prose, so compare on one line: a page says "at the end of the line that names it"
    // however its column breaks fall.
    const text = readFileSync(join(ROOT, page), "utf8").replace(/\s+/g, " ");
    assert.doesNotMatch(text, /on its own line/, `${page} says the marker is on a line of its own; it is on the command's line`);
    assert.doesNotMatch(text, /with the release that brings it/, `${page} names a release the help never prints`);
    assert.doesNotMatch(text, /at the end of (?:the|its) own line/, `${page} says the marker is on a line of its own`);
    assert.match(text, /at the end of (?:the|its) line\b/, `${page} does not say where the marker is printed`);
  }
  // The first screen carries the same paragraph, so it must make the same claim — and print the
  // marker: the usage entry at bin/vbcdx.js:89 says "(not supported by this version) on each such
  // line", which is this screen's other, correct, mention of it.
  const firstScreen = byName("vbcdx --help").lines.join(" ").replace(/\s+/g, " ");
  assert.doesNotMatch(firstScreen, /on its own line/, "the first screen says the marker is on a line of its own");
  assert.doesNotMatch(firstScreen, /with the release that brings it/, "the first screen names a release the help never prints");
  assert.doesNotMatch(firstScreen, /at the end of (?:the|its) own line/, "the first screen says the marker is on a line of its own");
  assert.match(firstScreen, /at the end of the line that names it/, "the first screen does not say where the marker is printed");
  assert.ok(firstScreen.includes(DEFERRED_MARKER), "the first screen never prints the marker");
});

test("each surface that lists deferred commands carries the marker", () => {
  const listing = surfaces().filter(({ lines }) =>
    lines.some((line) => namedCommands(line, KNOWN).some((command) => FIXTURE.deferred.includes(command))),
  );
  assert.ok(listing.length > 0, "some surface lists a deferred command");
  for (const { name, lines } of listing) {
    assert.ok(lines.join("\n").includes(DEFERRED_MARKER), `${name} lists a deferred command but never prints the marker`);
  }
  // The sidecar's page is where a reader goes from the page, so it names what this build defers.
  const sidecar = readFileSync(join(ROOT, "docs", "sidecar.md"), "utf8");
  assert.match(sidecar, /deferred/i);
  for (const command of FIXTURE.deferred.filter((c) => c.startsWith("sidecar "))) {
    const line = sidecar.split("\n").find((l) => l.includes(command));
    assert.ok(line, `docs/sidecar.md does not name sidecar "${command}"`);
    assert.ok(line.includes(DEFERRED_MARKER), `docs/sidecar.md names sidecar "${command}" without the marker`);
  }
});

test("the page's per-area claims are the shipped build's", () => {
  // Dispatch ships messages and deliveries only; Keyhole ships nothing yet; the sidecar's page
  // carries the count it defers. A build that changes any of that must change the page too.
  const sidecar = readFileSync(join(ROOT, "docs", "sidecar.md"), "utf8");
  const dispatch = FIXTURE.supported.filter((c) => c.startsWith("dispatch "));
  assert.deepEqual(dispatch, ["dispatch deliveries ack", "dispatch deliveries list", "dispatch messages list", "dispatch messages send"]);
  assert.deepEqual(FIXTURE.supported.filter((c) => c.startsWith("keyhole ")), []);
  const keyhole = FIXTURE.deferred.filter((c) => c.startsWith("keyhole "));
  assert.equal(keyhole.length, 48);
  assert.match(sidecar, /all 48 .*keyhole.* commands are deferred/i);
  assert.match(sidecar, /Dispatch ships[^.]*messages[^.]*deliveries/);
});
