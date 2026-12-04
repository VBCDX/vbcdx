// The first screen after install, and the page, teach the same two things: what a workspace is
// (everything is tied to one, and every service command takes one) and what a first install
// needs (a real agent pack, and a harness home that already exists).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFixture } from "../scripts/deferred-verbs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin", "vbcdx.js");
const TENET = "Everything should be tied to a workspace. This is a core tenet.";

function help() {
  const r = spawnSync(process.execPath, [BIN, "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

// What a first run reads before any command: the help above its Usage line.
function firstScreen() {
  const out = help();
  const i = out.indexOf("\nUsage:\n");
  assert.ok(i > 0, "the help has a Usage line after the first screen");
  return out.slice(0, i);
}

// The npm install of the pack is the only command the first screen tells you to run. It also
// names the sign-in path, in the same words as the page: the one string below is a verb the
// shipped build supports, so naming it cannot send a first run into (not supported by this
// version) — the verbs it defers stay behind `config service <area> --help`, where each is
// marked.
test("the first screen names a real agent pack and every harness home, then the tenet", () => {
  const head = firstScreen();
  assert.match(head, /^First run:\s+npm install -g @vbcdx\/dev-agents-plugin\b/m);
  for (const home of ["~/.claude", "CLAUDE_CONFIG_DIR", "~/.codex", "~/.config/opencode", "~/.hermes"]) {
    assert.ok(head.includes(home), `the first screen names the harness home ${home}`);
  }
  assert.ok(head.includes(TENET), "the first screen carries the tenet, word for word");
  // The tenet is product copy, not a note to the people writing the help: no first-person
  // instruction to the authors ("we should call it out") reaches a first run.
  assert.ok(!head.includes("we should call it out"), "the first screen carries no note to its authors");
  // The requirement, in plain words: every service command takes a workspace, and its id is
  // given by the operator. Deleting that sentence fails here.
  assert.match(head, /every service command takes one, shown <WS>/);
  assert.match(head, /given to you by whoever administers your workspace/);
  // The pack is named everywhere the help tells you to install one, so no placeholder is left.
  assert.ok(!help().includes("npm install -g <package>"), "the help no longer names a placeholder package");
});

// The sign-in path, in the page's own words, and the proof it is a path this build ships: every
// verb it names is in the fixture's supported set. Delete the paragraph and this fails; re-point
// it at `auth login token` (or any dispatch/keyhole `auth` verb, all deferred) and this fails.
const SIGNIN_PATH = [
  "sidecar auth login pw",
  "sidecar workspace create",
  "sidecar workspace list",
  "dispatch messages send",
  "dispatch messages list",
  "dispatch deliveries list",
  "dispatch deliveries ack",
];

test("the first screen names the sign-in path, and every verb in it ships", () => {
  const head = firstScreen().replace(/\s+/g, " ");
  const fixture = readFixture();
  for (const step of [
    "vbcdx config service sidecar auth login pw",
    "vbcdx config service sidecar workspace create or list",
    "vbcdx config service dispatch messages send or list",
    "vbcdx config service dispatch deliveries list or ack",
  ]) {
    assert.ok(head.includes(step), `the first screen names "${step}"`);
  }
  for (const command of SIGNIN_PATH) {
    assert.ok(fixture.supported.includes(command), `${command} is supported by ${fixture.source}`);
  }
  // The path is interactive only: token and sso are deferred in every area of this build.
  assert.ok(/ (token|sso)\b/.test(head) === false, "the first screen implies no non-interactive sign-in");
});

test("the page carries the tenet and the workspace requirement, before Install", () => {
  const md = readFileSync(join(ROOT, "README.md"), "utf8");
  assert.ok(md.includes(TENET), "the page has the tenet sentence, word for word");
  // The requirement: what a workspace is, that every service command takes one, and where its
  // id comes from.
  assert.match(md, /A workspace is what one team shares/);
  assert.match(md, /Every service command takes one/);
  assert.match(md, /your workspace id comes from whoever administers the workspace/);
  const install = md.indexOf("\n## Install\n");
  const tenet = md.indexOf(TENET);
  assert.ok(install > 0 && tenet > 0 && tenet < install, "the tenet is stated above the Install section");
});

// The install block is what a first run copies. It used to name `@next` because `latest` was a
// different build; on npmjs `latest` IS the release (0.4.0-rc.1 today) and there is no `next`
// tag, so the block is the plain install, names no dist-tag, and checks the version it lands on.
test("the install block is the public install, names no dist-tag, and checks the version", () => {
  const md = readFileSync(join(ROOT, "README.md"), "utf8");
  const install = md.slice(md.indexOf("\n## Install\n"));
  const block = install.slice(0, install.indexOf("\n## Quick start\n"));
  assert.ok(block.length > 0, "the page has the Install section");
  // The public install, and the version check that proves which build landed.
  assert.match(block, /npm install -g @vbcdx\/vbcdx\s*$/m);
  assert.match(block, /0\.4\.0-rc\.1/);
  assert.match(block, /vbcdx --version/);
  // npmjs' truth, stated: latest is the release, and npmjs carries no `next` tag.
  assert.match(block, /`latest` is the release/);
  assert.match(block, /no `next` tag/);
  // No line sends a reader to a dist-tag: `@next` is not installable on npmjs.
  assert.ok(!/@next/.test(block), "the install block names no dist-tag");
  assert.ok(!/npm install -g @vbcdx\/vbcdx@/.test(block), "no install line pins a tag");
});
