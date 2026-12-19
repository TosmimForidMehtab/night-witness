import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getConfig, hasSecret, loadEnvFileIfExists, requireModel } from "../src/config.js";

test("requireModel returns a <vendor>:<model> value", () => {
  assert.equal(requireModel({ OMEGA_MODEL: "nvidia:some/model" }), "nvidia:some/model");
});

test("requireModel fails naming OMEGA_MODEL when unset or malformed", () => {
  assert.throws(() => requireModel({}), /OMEGA_MODEL is not set/);
  assert.throws(() => requireModel({ OMEGA_MODEL: "   " }), /OMEGA_MODEL is not set/);
  assert.throws(() => requireModel({ OMEGA_MODEL: "justamodel" }), /<vendor>:<model>/);
  // A catalog id copied wholesale ("nvidia/nemotron-...:free") puts a slash in
  // the vendor segment; the vendor is the single token before the first colon.
  assert.throws(() => requireModel({ OMEGA_MODEL: "nvidia/nemotron-3-ultra-550b-a55b:free" }), /single token before the first colon/);
  assert.equal(requireModel({ OMEGA_MODEL: "nvidia:nvidia/nemotron-3-ultra-550b-a55b" }), "nvidia:nvidia/nemotron-3-ultra-550b-a55b");
});

test("getConfig trims values and defaults missing ones to empty strings", () => {
  assert.deepEqual(getConfig({ OMEGA_MODEL: " a:b ", SONAR_ORG: " org " }), {
    model: "a:b",
    sonarHostUrl: "",
    sonarProjectKey: "",
    sonarOrg: "org",
    githubRepository: "",
  });
});

test("hasSecret reports presence only", () => {
  assert.equal(hasSecret({ SONAR_TOKEN: "x" }, "SONAR_TOKEN"), true);
  assert.equal(hasSecret({ SONAR_TOKEN: "  " }, "SONAR_TOKEN"), false);
  assert.equal(hasSecret({}, "SONAR_TOKEN"), false);
});

test("loadEnvFileIfExists loads an existing file and tolerates a missing one", () => {
  const dir = mkdtempSync(join(tmpdir(), "nw-config-"));
  const envPath = join(dir, ".env");
  writeFileSync(envPath, "NW_TEST_LOADED=yes\n");
  assert.equal(loadEnvFileIfExists(envPath), true);
  assert.equal(process.env.NW_TEST_LOADED, "yes");
  delete process.env.NW_TEST_LOADED;
  assert.equal(loadEnvFileIfExists(join(dir, "missing.env")), false);
});
