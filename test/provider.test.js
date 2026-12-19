import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProvider, buildProviderRegistry, providerKeyEnvName } from "../src/omega/provider.js";

// Construction only: building a provider makes no network call. Live calls
// are exercised exclusively by doctor/smoke, never by offline tests.

test("providerKeyEnvName derives <VENDOR>_API_KEY from the vendor token", () => {
  assert.equal(providerKeyEnvName("nvidia:nvidia/nemotron-3-ultra-550b-a55b"), "NVIDIA_API_KEY");
  assert.equal(providerKeyEnvName("openai:gpt-4o-mini"), "OPENAI_API_KEY");
  assert.equal(providerKeyEnvName("anthropic:claude-sonnet-4-6"), "ANTHROPIC_API_KEY");
  assert.equal(providerKeyEnvName("my-vendor:some/model"), "MY_VENDOR_API_KEY");
});

test("buildProvider picks up the env key without exposing it in the result shape", () => {
  const withKey = buildProvider("nvidia:nvidia/nemotron-3-test", { NVIDIA_API_KEY: "nvapi-fake-test-value" });
  assert.equal(withKey.keyEnv, "NVIDIA_API_KEY");
  assert.equal(withKey.hasKey, true);
  assert.equal(withKey.provider.id, "nvidia:nvidia/nemotron-3-test");

  const withoutKey = buildProvider("nvidia:nvidia/nemotron-3-test", {});
  assert.equal(withoutKey.hasKey, false);
  assert.equal(withoutKey.provider.id, "nvidia:nvidia/nemotron-3-test");

  const blankKey = buildProvider("openai:gpt-4o-mini", { OPENAI_API_KEY: "   " });
  assert.equal(blankKey.hasKey, false);
});

test("buildProviderRegistry registers exactly the built provider", () => {
  const { registry, provider } = buildProviderRegistry("nvidia:test/model", { NVIDIA_API_KEY: "nvapi-fake-test-value" });
  assert.deepEqual([...registry.list()], ["nvidia:test/model"]);
  assert.equal(registry.get("nvidia:test/model"), provider);
});
