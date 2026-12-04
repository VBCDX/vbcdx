#!/usr/bin/env node
// The service commands a shipped `vbcdx-svc` lists, and which of them it defers.
//
// `vbcdx config service <area> …` runs the installed sidecar's own binary, so the set of
// commands that binary marks `(not supported by this version)` is a property of the build,
// not of this repository. The page and the first screen must not name one of those as usable,
// so `test/deferred-verbs.test.js` checks them against `test/fixtures/sidecar-verbs.json`,
// and this script is what writes that fixture from a real binary:
//
//   node scripts/deferred-verbs.mjs --bin /path/to/vbcdx-svc --write
//   node scripts/deferred-verbs.mjs --bin /path/to/vbcdx-svc --check   # release drift check
//
// `--check` exits 1 when the fixture and the binary disagree, which is the check to run
// against the build a release would publish.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = join(HERE, "..", "test", "fixtures", "sidecar-verbs.json");

/** The areas `vbcdx config service` runs: the sidecar's own, Keyhole's and Dispatch's. */
export const AREAS = Object.freeze(["sidecar", "dispatch", "keyhole"]);

/** The suffix every deferred command's description carries. */
export const DEFERRED_MARKER = "(not supported by this version";

/**
 * The entries of a `Commands:` block. A description that wraps is joined onto its entry, so a
 * marker on a continuation line still counts for the command it belongs to.
 */
export function parseCommands(help) {
  const lines = help.split("\n");
  const start = lines.findIndex((line) => line.trimEnd() === "Commands:");
  if (start < 0) return [];
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) break;
    const entry = /^ {2}(\S+)\s{2,}(\S.*)$/.exec(line);
    if (entry) out.push({ name: entry[1], description: entry[2] });
    else if (out.length) out[out.length - 1].description += ` ${line.trim()}`;
  }
  return out;
}

/** `help` is a command every area has; it is never part of the product's surface. */
const isHelp = (words) => words[words.length - 1] === "help";

/**
 * Every leaf command under the three areas, read from the binary's own `--help`. A node with
 * subcommands is a group, not a command, so only leaves are returned.
 */
export function scanVerbs(bin, run = defaultRun) {
  const seen = new Map();
  const children = new Map();
  const queue = AREAS.map((area) => [area]);
  for (const path of queue) seen.set(path.join(" "), "");
  while (queue.length) {
    const path = queue.shift();
    const words = path.join(" ");
    const { status, stdout, stderr } = run(bin, [...path, "--help"]);
    if (status !== 0) throw new Error(`${words} --help exited ${status}: ${stderr.trim()}`);
    const entries = parseCommands(stdout);
    children.set(words, entries.map((e) => e.name));
    for (const { name, description } of entries) {
      if (name === "help") continue;
      const child = [...path, name];
      if (seen.has(child.join(" "))) continue;
      seen.set(child.join(" "), description);
      queue.push(child);
    }
  }
  const verbs = [];
  for (const [words, description] of seen) {
    if (!words) continue;
    const leaf = (children.get(words) || []).length === 0;
    if (leaf && !isHelp(words.split(" "))) verbs.push({ words, description });
  }
  verbs.sort((a, b) => a.words.localeCompare(b.words));
  return {
    deferred: verbs.filter((v) => v.description.includes(DEFERRED_MARKER)).map((v) => v.words),
    supported: verbs.filter((v) => !v.description.includes(DEFERRED_MARKER)).map((v) => v.words),
  };
}

function defaultRun(bin, args) {
  const r = spawnSync(bin, args, { encoding: "utf8", env: { ...process.env, HOME: process.env.HOME || "/nonexistent" } });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}

/** The build a fixture was written from: `vbcdx-svc 0.4.0-rc.1`, never a local path. */
export function versionOf(bin, run = defaultRun) {
  const { status, stdout, stderr } = run(bin, ["--version"]);
  if (status !== 0) throw new Error(`${bin} --version exited ${status}: ${stderr.trim()}`);
  return stdout.trim();
}

export function readFixture(file = FIXTURE) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** The fixture's shape and the one invariant the page relies on. */
export function checkFixture(fixture) {
  const problems = [];
  const deferred = fixture.deferred || [];
  const supported = fixture.supported || [];
  if (!deferred.length) problems.push("the fixture defers no command");
  if (!supported.length) problems.push("the fixture supports no command");
  for (const words of [...deferred, ...supported]) {
    const [area] = words.split(" ");
    if (!AREAS.includes(area)) problems.push(`${words}: not under ${AREAS.join(", ")}`);
    if (isHelp(words.split(" "))) problems.push(`${words}: help is not a command`);
  }
  for (const words of deferred) {
    if (supported.includes(words)) problems.push(`${words}: both deferred and supported`);
  }
  return problems;
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const bin = arg("--bin");
  const json = argv.includes("--json");
  const write = argv.includes("--write");
  const check = argv.includes("--check");
  if (!bin) {
    process.stderr.write("usage: deferred-verbs.mjs --bin <vbcdx-svc> [--write|--check] [--json]\n");
    return 2;
  }
  const scanned = scanVerbs(bin);
  const fixture = {
    source: versionOf(bin),
    areas: [...AREAS],
    deferred: scanned.deferred,
    supported: scanned.supported,
  };
  const problems = checkFixture(fixture);
  if (problems.length) {
    for (const p of problems) process.stderr.write(`deferred-verbs: ${p}\n`);
    return 1;
  }
  if (check) {
    const known = readFixture();
    const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
    const drift = [];
    for (const key of ["deferred", "supported"]) {
      for (const words of scanned[key]) if (!known[key].includes(words)) drift.push(`now ${key}: ${words}`);
      for (const words of known[key]) if (!scanned[key].includes(words)) drift.push(`no longer ${key}: ${words}`);
    }
    if (!same(known.areas || [], fixture.areas)) drift.push(`areas: ${known.areas} vs ${fixture.areas}`);
    for (const d of drift) process.stderr.write(`deferred-verbs: ${d}\n`);
    if (drift.length) {
      process.stderr.write("deferred-verbs: the fixture is not this build: regenerate with --write\n");
      return 1;
    }
    process.stdout.write(`deferred-verbs: ${scanned.deferred.length} deferred, ${scanned.supported.length} supported, matches the fixture\n`);
    return 0;
  }
  if (write) {
    writeFileSync(FIXTURE, `${JSON.stringify(fixture, null, 2)}\n`);
    process.stdout.write(`deferred-verbs: wrote ${FIXTURE}: ${scanned.deferred.length} deferred, ${scanned.supported.length} supported\n`);
    return 0;
  }
  if (json) {
    process.stdout.write(`${JSON.stringify(scanned, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`deferred (${scanned.deferred.length}):\n`);
  for (const words of scanned.deferred) process.stdout.write(`  ${words}\n`);
  process.stdout.write(`supported (${scanned.supported.length}):\n`);
  for (const words of scanned.supported) process.stdout.write(`  ${words}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
