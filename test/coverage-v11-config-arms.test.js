// Coverage for the remaining untaken branches of src/config/config.js and
// src/config/integrations.js at this commit.
//
// Each case drives the exported caller the installer uses (loadHermesRouting, loadIntegrations)
// at the boundary the arm exists for, and asserts the visible result, so an arm that stops being
// taken, or starts behaving as the other side, fails here.
//
// Arms covered here, by file and line at the commit this file was written against:
//   config.js:200        a per-role VBCDX_AGENTS_HERMES_MODEL_<ROLE> value that is not a model
//                        name is refused, naming the variable
//   config.js:214        a base URL with only per-role models resolves `model` to null, not ""
//   integrations.js:97   a directory stat that fails with no errno says "read error"
//   integrations.js:105  an open that fails with no errno is a read error; ELOOP alone is the
//                        symlink refusal, so the two arms are told apart
//   integrations.js:110  without process.geteuid the ownership check compares the file's own uid
//   integrations.js:124  a manifest read that fails with no errno says "read error", not a parse
//                        error

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { tempDir } from "./helpers/temp-dir.js";
import { loadHermesRouting } from "../src/config/config.js";
import { loadIntegrations } from "../src/config/integrations.js";
import { EXIT } from "../src/errors.js";

function refusal(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected the call to refuse");
}

// Replace one export of a builtin module for the duration of `fn`, and re-link the named
// imports the modules under test hold (the seam test/coverage-v10-sources-arms.test.js uses).
function withBuiltinMock(t, module, name, impl, fn) {
  const real = module[name];
  t.mock.method(module, name, (...args) => impl(real, ...args));
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

const BASE = "https://llm.example.test";

// A valid integrations file and the manifest it names. modes are the runner's (0022), so the
// trusted-file check sees what an operator's own 0600 file looks like.
function integrationPair() {
  const dir = tempDir("vbcdx-cov-v11-integ-");
  const manifest = join(dir, "forgejo.json");
  const tool = { name: "list_issues", description: "list", inputSchema: {}, outputSchema: {}, effect: "read", required_permissions: [] };
  writeFileSync(manifest, JSON.stringify({ schema_version: 1, service: "forgejo", contract: "vbcdx.forgejo/1", package_version: "1.0.0", tools: [tool] }), { mode: 0o600 });
  const integrations = join(dir, "integrations.json");
  writeFileSync(integrations, JSON.stringify({ schema_version: 1, services: {
    forgejo: { server_name: "forgejo", manifest_file: manifest },
  } }), { mode: 0o600 });
  return { dir, integrations, manifest };
}

describe("src/config/config.js hermes routing", () => {
  test("a per-role model that is not a model name is refused", () => {
    // config.js:200. The per-role key is checked before it can become a YAML scalar.
    const bad = new Map([[`VBCDX_AGENTS_HERMES_BASE_URL`, BASE], ["VBCDX_AGENTS_HERMES_MODEL_CODER_AGENT", "not a model"]]);
    const err = refusal(() => loadHermesRouting(bad));
    assert.equal(err.name, "InstallerError");
    assert.equal(err.code, EXIT.CONFIG);
    assert.equal(err.message, "VBCDX_AGENTS_HERMES_MODEL_CODER_AGENT is not a valid model name.");

    // The same key with a model-shaped value takes it, and the suffix reaches the map as the
    // role id's spelling (registry normalizeSuffix: lower case, "_" is "-").
    const ok = loadHermesRouting(new Map([[`VBCDX_AGENTS_HERMES_BASE_URL`, BASE], ["VBCDX_AGENTS_HERMES_MODEL_CODER_AGENT", "gpt-4o"]]));
    assert.equal(ok.roleModels["coder-agent"], "gpt-4o");
  });

  test("a base URL with only per-role models resolves model to null", () => {
    // config.js:214, the `|| null` operand. Dropping it leaves "" and this deep-equal fails.
    const routing = loadHermesRouting(new Map([[`VBCDX_AGENTS_HERMES_BASE_URL`, BASE], ["VBCDX_AGENTS_HERMES_MODEL_CODER_AGENT", "gpt-4o"]]));
    assert.deepEqual(routing, { baseUrl: BASE, roleModels: { "coder-agent": "gpt-4o" }, model: null });
    assert.equal(routing.model, null, "no base model is null, never the empty string");
  });
});

describe("src/config/integrations.js trusted reads", () => {
  test("an integrations directory stat that fails without an errno says read error", (t) => {
    // integrations.js:97, the `err.code || "read error"` operand.
    const dir = tempDir("vbcdx-cov-v11-integ-");
    const abs = join(dir, "integrations.json");

    const err = withBuiltinMock(t, fs, "statSync", (real, p, ...rest) => {
      if (String(p) === dir) throw new Error("the disk went away");
      return real(p, ...rest);
    }, () => refusal(() => loadIntegrations(abs)));

    assert.equal(err.name, "InstallerError");
    assert.equal(err.code, EXIT.CONFIG);
    assert.equal(err.message, `Cannot read integrations file: ${abs} (read error).`);
  });

  test("an integrations open that fails without an errno is a read error, not a symlink", (t) => {
    // integrations.js:105, `err.code || "read error"`. The ELOOP case below is the arm the
    // fallback must not name: a codeless failure is not a symlink.
    const pair = integrationPair();

    const plain = withBuiltinMock(t, fs, "openSync", (real, p, ...rest) => {
      if (String(p) === pair.integrations) throw new Error("the disk went away");
      return real(p, ...rest);
    }, () => refusal(() => loadIntegrations(pair.integrations)));

    assert.equal(plain.code, EXIT.CONFIG);
    assert.equal(plain.message, `Cannot read integrations file: ${pair.integrations} (read error).`);
    assert.doesNotMatch(plain.message, /symlink/);

    // The other side of the same catch: ELOOP is the symlink refusal.
    const loop = withBuiltinMock(t, fs, "openSync", (real, p, ...rest) => {
      if (String(p) === pair.integrations) throw Object.assign(new Error("too many symbolic links"), { code: "ELOOP" });
      return real(p, ...rest);
    }, () => refusal(() => loadIntegrations(pair.integrations)));

    assert.equal(loop.code, EXIT.CONFIG);
    assert.match(loop.message, /^Refusing the integrations file .*: it is a symlink\./);
  });

  test("without process.geteuid the ownership check uses the file uid", (t) => {
    // integrations.js:110, the `: st.uid` operand. The file is owned by 12345 and so is the
    // checked identity, so the pair loads. Inverting it (`: -1`) refuses: 12345 is neither -1
    // nor root. A real file owned by the caller would pass on a root runner either way.
    const pair = integrationPair();
    const saved = process.geteuid;
    process.geteuid = undefined;
    try {
      const res = withBuiltinMock(t, fs, "fstatSync", () => ({ isFile: () => true, uid: 12345, mode: 0o600 }),
        () => loadIntegrations(pair.integrations));
      assert.equal(res.services.forgejo.serverName, "forgejo");
      assert.deepEqual(res.services.forgejo.tools, ["list_issues"]);
    } finally {
      process.geteuid = saved;
    }
  });

  test("a manifest read that fails without an errno says read error", (t) => {
    // integrations.js:124, the same fallback on the manifest read, so a codeless failure is not
    // reported as a JSON parse error.
    const pair = integrationPair();

    const err = withBuiltinMock(t, fs, "readFileSync", (real, p, ...rest) => {
      if (String(p) === pair.manifest) throw new Error("the disk went away");
      return real(p, ...rest);
    }, () => refusal(() => loadIntegrations(pair.integrations)));

    assert.equal(err.code, EXIT.CONFIG);
    assert.equal(err.message, `Cannot read forgejo manifest: ${pair.manifest} (read error).`);
    assert.equal(dirname(pair.manifest), pair.dir);
  });
});
