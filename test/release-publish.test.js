// scripts/release-publish.sh: the tag-only publish of this
// package to the test registry. The script runs from a scratch copy (its own package.json) with a
// fake npm that resolves a scoped package's registry the way npm does: `--@vbcdx:registry=` on the
// command line, then a project .npmrc, then the userconfig's `@vbcdx:registry`, then `--registry`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, chmodSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { hostPlatform } from "../src/service/artifact.js";
import { parsePublicKey } from "../src/service/minisign.js";
import { RELEASE_KEYS } from "../src/service/trust.js";
import { sha256 } from "../src/fs/safe-writer.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TOKEN = "TEST-TOKEN-CANARY-0123456789";
const REG = "https://npm.test.example/";

const FAKE_NPM = `#!/usr/bin/env bash
echo "npm $*" >> "$NPM_LOG"
args=("$@") uc= cli= reg=
for ((i = 0; i < \${#args[@]}; i++)); do
  case \${args[i]} in
    --userconfig) uc=\${args[i+1]};;
    --registry) reg=\${args[i+1]};;
    --@vbcdx:registry=*) cli=\${args[i]#--@vbcdx:registry=};;
  esac
done
[ -n "$uc" ] && cp "$uc" "$NPM_LOG.npmrc" && echo "userconfig $(stat -c %a "$uc") $uc" >> "$NPM_LOG"
scope() { [ -f "$1" ] && sed -n 's/^@vbcdx:registry=//p' "$1" | tail -n 1; }
eff=$cli
[ -n "$eff" ] || eff=$(scope .npmrc)
[ -n "$eff" ] || eff=$(scope "$uc")
[ -n "$eff" ] || eff=$reg
host=\${eff#*://}
auth=$(grep -F "//$host:_authToken=" "$uc" | sed -n 's/.*_authToken=\\\${\\(.*\\)}$/\\1/p' | tail -n 1)
echo "effective $eff auth=\${auth:-none} token=\${NPM_TEST_REGISTRY_TOKEN:+present}" >> "$NPM_LOG"
`;

function scratch(version = "0.2.0", extra = { publishConfig: { access: "public" } }) {
  const dir = mkdtempSync(join(tmpdir(), "vbcdx-release-"));
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "bin"));
  copyFileSync(join(ROOT, "scripts", "release-publish.sh"), join(dir, "scripts", "release-publish.sh"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@vbcdx/vbcdx", version, ...extra }) + "\n");
  writeFileSync(join(dir, "bin", "npm"), FAKE_NPM);
  chmodSync(join(dir, "bin", "npm"), 0o755);
  return dir;
}

function publish(dir, env = {}) {
  const log = join(dir, "npm.log");
  const r = spawnSync("bash", [join(dir, "scripts", "release-publish.sh")], {
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`, NPM_LOG: log,
      GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/v0.2.0",
      NPM_TEST_REGISTRY: REG, NPM_TEST_REGISTRY_TOKEN: TOKEN, ...env,
    },
  });
  const out = (r.stdout || "") + (r.stderr || "");
  return { status: r.status, out, log: existsSync(log) ? readFileSync(log, "utf8") : "", npmrc: existsSync(`${log}.npmrc`) ? readFileSync(`${log}.npmrc`, "utf8") : "" };
}

/** A .tgz holding exactly the `package/` directory under `parent`, as npm publishes one. */
function tarball(out, parent) {
  const r = spawnSync("tar", ["-czf", out, "-C", parent, "package"], { encoding: "utf8" });
  assert.equal(r.status, 0, `tar could not build ${out}: ${r.stderr}`);
  assert.ok(existsSync(out), `${out} was not written`);
}

function withScratch(fn, version, extra) {
  const dir = scratch(version, extra);
  try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("a v<version> tag publishes this package to the test registry, as next, with its token", () => withScratch((dir) => {
  const r = publish(dir);
  assert.equal(r.status, 0, r.out);
  assert.match(r.log, /^npm publish \. --registry https:\/\/npm\.test\.example\/ --@vbcdx:registry=https:\/\/npm\.test\.example\/ --userconfig \S+ --tag next$/m);
  assert.doesNotMatch(r.log, /--tag latest/, "latest moves only after the scan, by hand");
  assert.match(r.log, /^effective https:\/\/npm\.test\.example\/ auth=NPM_TEST_REGISTRY_TOKEN token=present$/m);
  assert.match(r.npmrc, /^\/\/npm\.test\.example\/:_authToken=\$\{NPM_TEST_REGISTRY_TOKEN\}$/m, "the userconfig names the token's variable");
  assert.match(r.out, /published to npm\.test\.example as next$/m, "the log names the host only");
  assert.ok(!r.out.includes(TOKEN) && !r.log.includes(TOKEN) && !r.npmrc.includes(TOKEN), "the token is in no argv, file or output");
  const [, mode, path] = r.log.match(/^userconfig (\d+) (\S+)$/m) || [];
  assert.equal(mode, "600", "the userconfig is written 0600");
  assert.ok(path && !existsSync(path) && !existsSync(dirname(path)), "the userconfig and its directory are gone afterwards");
}));

for (const [name, publishConfig] of [
  ["publishConfig.registry", { registry: "https://wrong.example/" }],
  ["publishConfig's @vbcdx:registry", { "@vbcdx:registry": "https://wrong.example/" }],
]) {
  test(`publish refuses a package.json that names a registry (${name}), before npm runs`, () => withScratch((dir) => {
    const r = publish(dir);
    assert.notEqual(r.status, 0, "it published");
    assert.equal(r.log, "", "npm ran");
    assert.match(r.out, /publishConfig names a registry/);
  }, "0.2.0", { publishConfig }));
}

test("a pre-release is published as next, never latest", () => withScratch((dir) => {
  const r = publish(dir, { GITHUB_REF: "refs/tags/v0.3.0-rc.1" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.log, /--tag next$/m);
  assert.doesNotMatch(r.log, /--tag latest/);
}, "0.3.0-rc.1"));

test("a project .npmrc can't redirect the publish", () => withScratch((dir) => {
  writeFileSync(join(dir, ".npmrc"), "@vbcdx:registry=https://wrong.example/\n");
  const r = publish(dir);
  assert.equal(r.status, 0, r.out);
  assert.match(r.log, /^effective https:\/\/npm\.test\.example\/ /m);
  assert.doesNotMatch(r.log, /wrong\.example/);
}));

const refusals = [
  ["a pull request", { GITHUB_EVENT_NAME: "pull_request" }, /only a v\* tag push is published/],
  ["a push to main", { GITHUB_REF: "refs/heads/main" }, /only a v\* tag push is published/],
  ["a tag that isn't package.json's version", { GITHUB_REF: "refs/tags/v0.2.1" }, /the tag is not v0\.2\.0/],
  ["no test registry", { NPM_TEST_REGISTRY: "" }, /NPM_TEST_REGISTRY is not set/],
  ["a cleartext registry", { NPM_TEST_REGISTRY: "http://npm.test.example/" }, /must be an https URL ending in \//],
  ["no trailing /", { NPM_TEST_REGISTRY: "https://npm.test.example" }, /must be an https URL ending in \//],
  ["credentials in the URL", { NPM_TEST_REGISTRY: "https://u:URL-PW-CANARY@npm.test.example/" }, /must not carry credentials/],
  ["a non-ASCII host", { NPM_TEST_REGISTRY: "https://npm.tést.example/" }, /not a plain ASCII host name/],
  ["npmjs", { NPM_TEST_REGISTRY: "https://registry.npmjs.org/" }, /names a public registry/],
  ["npmjs, upper case", { NPM_TEST_REGISTRY: "https://REGISTRY.npmjs.org/" }, /names a public registry/],
  ["npmjs with a trailing dot", { NPM_TEST_REGISTRY: "https://registry.npmjs.org./" }, /names a public registry/],
  ["npmjs on :443", { NPM_TEST_REGISTRY: "https://registry.npmjs.org:443/" }, /names a public registry/],
  ["npmjs with a trailing dot and :443", { NPM_TEST_REGISTRY: "https://Registry.npmjs.org.:443/" }, /names a public registry/],
  ["npmjs with a trailing dot and another port", { NPM_TEST_REGISTRY: "https://registry.npmjs.org.:8443/" }, /names a public registry/],
  ["the yarnpkg mirror", { NPM_TEST_REGISTRY: "https://registry.yarnpkg.com/" }, /names a public registry/],
  ["GitHub's registry", { NPM_TEST_REGISTRY: "https://npm.pkg.github.com/" }, /names a public registry/],
  ["an empty token", { NPM_TEST_REGISTRY_TOKEN: "" }, /NPM_TEST_REGISTRY_TOKEN secret is empty/],
  ["a token with a newline", { NPM_TEST_REGISTRY_TOKEN: "abc\n//evil.example/:_authToken=x" }, /not one line of printable characters/],
  ["a token with a space", { NPM_TEST_REGISTRY_TOKEN: "abc def" }, /not one line of printable characters/],
  ["an npmrc expansion in the registry path", { NPM_TEST_REGISTRY: "https://npm.test.example/${HOME}/" }, /path has characters outside a plain URL path/],
  ["a newline in the registry path", { NPM_TEST_REGISTRY: "https://npm.test.example/a\nb/" }, /path has characters outside a plain URL path/],
  ["a space in the registry path", { NPM_TEST_REGISTRY: "https://npm.test.example/a b/" }, /path has characters outside a plain URL path/],
];
for (const [name, env, want] of refusals) {
  test(`publish refuses ${name}, before npm runs`, () => withScratch((dir) => {
    const r = publish(dir, env);
    assert.notEqual(r.status, 0, `${name}: it published`);
    assert.equal(r.log, "", `${name}: npm ran`);
    assert.match(r.out, want);
    assert.ok(!r.out.includes("URL-PW-CANARY"), "a refused URL is not printed");
  }));
}

test("the workflow checks the sidecar build against the deferred-verbs fixture before publishing", () => {
  // Parsed, not read in file order: a step only runs in its job's sequence, so the properties
  // that matter (same job, gate first, nothing skips it, tests before it) are job facts, not
  // text positions. A flat split of the file passes a gate moved to a parallel job, and a
  // comment that mentions `npm test` attaches to the wrong step.
  const wf = parse(readFileSync(join(ROOT, ".forgejo", "workflows", "release.yml"), "utf8"));
  const stepOf = (want) => {
    for (const [job, def] of Object.entries(wf.jobs)) {
      const index = def.steps.findIndex(want);
      if (index >= 0) return { job, def, index, step: def.steps[index] };
    }
    return null;
  };
  const runs = (text) => (s) => typeof s.run === "string" && s.run.includes(text);
  const runIs = (text) => (s) => typeof s.run === "string" && s.run.trim() === text;

  const gateAt = stepOf(runs("scripts/deferred-verbs.mjs"));
  assert.ok(gateAt, "no step runs scripts/deferred-verbs.mjs");
  const gate = gateAt.step.run;

  // The release check is `--check` against a real build; `--write` would rewrite the fixture.
  assert.match(gate, /scripts\/deferred-verbs\.mjs --bin \S+ --check$/m);
  assert.doesNotMatch(gate, /--write/, "`--write` would rewrite the fixture instead of comparing it");
  assert.match(gate, /@vbcdx\/sidecar-\$platform@\$version/, "it fetches the platform package the installer installs");
  assert.doesNotMatch(JSON.stringify(gateAt.step), /secrets\./, "the gate reads the registry anonymously; the token stays in the publish step");

  // Every npm call names the test registry itself. The runner's own npmrc may name a
  // `@vbcdx:registry` (this host's does), so an unqualified scoped read is not the check: one
  // version lookup, the signed meta package, and the platform package.
  assert.equal([...gate.matchAll(/--registry "\$NPM_TEST_REGISTRY"/g)].length, 3, "every npm call passes --registry");
  assert.equal([...gate.matchAll(/--@vbcdx:registry="\$NPM_TEST_REGISTRY"/g)].length, 3, "every npm call overrides the scoped registry");

  // B1: the step aborts on the first failed command. Without this, `npm view` printing a
  // version and exiting 1 is ignored, the package packs, and the gate passes on an input it
  // never resolved. It must be the block's first line, so nothing runs before it.
  assert.equal(gate.split("\n")[0].trim(), "set -euo pipefail", "the gate aborts on the first failed command");

  // B2: nothing skips it. A step `if:` (even `if: false`), `continue-on-error`, or a job-level
  // condition would let the publish run without the check.
  assert.equal(Object.hasOwn(gateAt.step, "if"), false, "the gate step has no condition that can skip it");
  assert.equal(Object.hasOwn(gateAt.step, "continue-on-error"), false, "a failed gate fails the job");
  assert.equal(Object.hasOwn(gateAt.def, "if"), false, "the gate's job has no condition that can skip it");

  // B3: one job, and the gate is one of its earlier steps. A gate in another job (with or
  // without `needs:`) is not ordered by the runner against the publish step.
  const publishAt = stepOf(runIs("scripts/release-publish.sh"));
  assert.ok(publishAt, "no step runs scripts/release-publish.sh");
  assert.equal(gateAt.job, publishAt.job, "the gate and the publish are steps of one job, so the gate is ordered before it");
  assert.ok(gateAt.index < publishAt.index, "the gate runs before the publish");

  const testsAt = stepOf(runIs("npm test"));
  assert.ok(testsAt, "no step runs npm test");
  assert.equal(testsAt.job, gateAt.job, "the tests the gate extends run in its job");
  assert.ok(testsAt.index < gateAt.index, "the tests run before the gate");

  // Nothing is trusted before it is checked, as for every build the installer fetches: a
  // platform package is a registry write by a party this job does not trust with the publish
  // token, so the meta package's signed `checksums.json` is fetched and verified with the
  // verifier and the keys `vbcdx install service` uses, and the fetched binary runs only after.
  assert.match(gate, /npm pack "@vbcdx\/sidecar@\$version"/, "it fetches the signed meta package");
  assert.match(gate, /import \{ verifyRelease \} from "\.\/src\/service\/artifact\.js"/, "it reuses the in-tree verifier");
  assert.match(gate, /import \{ RELEASE_KEYS \} from "\.\/src\/service\/trust\.js"/, "it verifies against the pinned keys");
  assert.match(gate, /verifyRelease\(\{ root, service: "sidecar", platformId, version, trustedKeys: RELEASE_KEYS, binRoots: \[join\(root, "node_modules"\)\] \}\)/,
    "the signature, the trusted comment's package and version, and this platform's checksums are all checked");

  // The file that is hashed and the file that runs are one file, by construction: only the
  // nested layout is searched (the installer's own `binRoots`), the verifier's returned path is
  // what is exec'd, and the step fails loudly if that path is not the tree it built. A flat copy
  // in the meta tarball therefore cannot be verified while another file runs.
  assert.match(gate, /release\.binaries\.find\(\(b\) => b\.name === "vbcdx-svc"\)/, "it takes the path the verifier returned");
  assert.doesNotMatch(gate, /--bin "\$tmp\//, "it must not rebuild the path the verifier hashed");
  assert.match(gate, /\[ "\$svc" = "\$tmp\/meta\/node_modules\/@vbcdx\/sidecar-\$platform\/bin\/vbcdx-svc" \]/,
    "the verified path is checked against the tree the step built");
  assert.match(gate, /--bin "\$svc" --check$/m, "the check runs the verified path");
  assert.match(gate, /the verified binary is \$svc, not the path this step runs/, "a path it did not build fails loudly, no fallback");

  const verifiedAt = gate.indexOf("verifyRelease({");
  const checkedAt = gate.indexOf("scripts/deferred-verbs.mjs --bin");
  assert.ok(verifiedAt >= 0 && verifiedAt < checkedAt, "the fetched binary runs only after it is verified");

  // Every registry read is anonymous by the invocation, not by the runner image: no userconfig,
  // so an ambient `~/.npmrc` token for this host is never sent.
  const reads = gate.split("\n").filter((l) => /\bnpm (view|pack)\b/.test(l));
  assert.equal(reads.length, 3, "one version lookup and two packs");
  for (const line of reads) assert.match(line, /--userconfig \/dev\/null/, `a registry read that could send an ambient token: ${line}`);
});

test("the gate refuses a release whose signature does not verify, and does not run it", () => {
  const wf = parse(readFileSync(join(ROOT, ".forgejo", "workflows", "release.yml"), "utf8"));
  const step = wf.jobs.publish.steps.find((s) => typeof s.run === "string" && s.run.includes("scripts/deferred-verbs.mjs"));
  assert.ok(step, "no gate step to run");
  const dir = mkdtempSync(join(tmpdir(), "vbcdx-gate-"));
  try {
    const version = "0.2.0";
    const platform = hostPlatform();
    const bin = Buffer.from("#!/bin/sh\necho 'a build that must never run'\n");
    const svcPath = `@vbcdx/sidecar-${platform}/bin/vbcdx-svc`;
    // The meta package: signed checksums.json, and a .minisig that is well formed, carries a
    // pinned key's id, and does not sign these bytes — one flipped byte, in effect.
    const meta = join(dir, "meta-src", "package");
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, "checksums.json"), `${JSON.stringify({
      schema: 1, package: "@vbcdx/sidecar", version, files: { [svcPath]: sha256(bin) },
    })}\n`);
    const keyId = parsePublicKey(RELEASE_KEYS[0]).keyId;
    const sig = Buffer.concat([Buffer.from("ED"), keyId, Buffer.alloc(64, 7)]);
    writeFileSync(join(meta, "checksums.json.minisig"),
      "untrusted comment: signature from the vbcdx release key\n" + `${sig.toString("base64")}\n` +
      `trusted comment: vbcdx-release @vbcdx/sidecar ${version}\n` + `${Buffer.alloc(64, 9).toString("base64")}\n`);
    writeFileSync(join(meta, "package.json"), `${JSON.stringify({ name: "@vbcdx/sidecar", version })}\n`);
    const plat = join(dir, "platform-src", "package", "bin");
    mkdirSync(plat, { recursive: true });
    writeFileSync(join(plat, "vbcdx-svc"), bin, { mode: 0o755 });
    tarball(join(dir, "meta.tgz"), join(dir, "meta-src"));
    tarball(join(dir, "platform.tgz"), join(dir, "platform-src"));
    // A fake npm: the version lookup, and a pack that serves the tree above under the name npm
    // would print. Nothing reaches a registry.
    writeFileSync(join(dir, "npm"), `#!/usr/bin/env bash
set -u
case "\${1:-}" in
  view) printf '%s\\n' "$FAKE_VERSION" ;;
  pack)
    shift; dest=. spec=
    args=("\$@")
    for ((i = 0; i < \${#args[@]}; i++)); do
      case "\${args[i]}" in
        --pack-destination) dest=\${args[i+1]} ;;
        --*) ;;
        *) [ -z "$spec" ] && spec=\${args[i]} ;;
      esac
    done
    case "$spec" in
      "@vbcdx/sidecar@"*)   src=$FAKE_META;     name=vbcdx-sidecar-$FAKE_VERSION.tgz ;;
      *)                    src=$FAKE_PLATFORM; name=vbcdx-sidecar-$FAKE_PLATFORM_ID-$FAKE_VERSION.tgz ;;
    esac
    cp "$src" "$dest/$name" && printf '%s\\n' "$name" ;;
  *) echo "the fake npm was asked for \${1:-nothing}" >&2; exit 1 ;;
esac
`);
    chmodSync(join(dir, "npm"), 0o755);
    const script = join(dir, "gate.sh");
    writeFileSync(script, step.run);
    const r = spawnSync("bash", [script], {
      encoding: "utf8", cwd: ROOT, timeout: 120000,
      env: {
        ...process.env, PATH: `${dir}:${process.env.PATH}`, NPM_TEST_REGISTRY: "https://npm.test.example/",
        FAKE_VERSION: version, FAKE_META: join(dir, "meta.tgz"),
        FAKE_PLATFORM: join(dir, "platform.tgz"), FAKE_PLATFORM_ID: platform,
      },
    });
    const out = (r.stdout || "") + (r.stderr || "");
    // The failures the guards exist for: a signature that does not verify, and a failed
    // verification that is swallowed and followed by the check anyway.
    assert.notEqual(r.status, 0, `the gate passed a release it could not verify:\n${out}`);
    assert.match(out, /minisign: the signature does not match the file/, `the refusal is the signature's:\n${out}`);
    assert.doesNotMatch(out, /matches the fixture/, `the gate ran the unverified binary:\n${out}`);
    assert.doesNotMatch(out, /the verification wrote no verified path/, `the gate continued past a failed verification:\n${out}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
