import { ProviderRegistry, createProviderFromModel } from "@future-agi/omega-core";

/**
 * The environment variable a vendor:model spec reads its API key from.
 * Matches createProviderFromModel's documented behavior ("apiKey, else read
 * from the vendor's env var"): nvidia -> NVIDIA_API_KEY, openai ->
 * OPENAI_API_KEY, anthropic -> ANTHROPIC_API_KEY, and so on.
 */
export function providerKeyEnvName(modelSpec) {
  const vendor = String(modelSpec).split(":")[0]?.trim().toLowerCase() ?? "";
  const upper = vendor.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  return `${upper}_API_KEY`;
}

/**
 * Build the live provider for `modelSpec` (e.g. "nvidia:nvidia/nemotron-3-ultra-550b-a55b").
 *
 * The key is taken from `env[<VENDOR>_API_KEY]` when present and passed as
 * the provider's apiKey option; the value is never logged. When no key is
 * present the provider is still built (createProviderFromModel does not
 * require one up front) and the first live call fails with the vendor's own
 * missing-key error, which doctor surfaces by name.
 *
 * Note: keys stored by `omega setup`/`omega auth login` live in the Omega
 * credential store (~/.omega/connect.json); the SDK provider does not read
 * that store, so the same key must also be present in the environment
 * (local .env, gitignored) for library runs. Doctor reports this precisely.
 */
export function buildProvider(modelSpec, env = process.env, options = {}) {
  const keyEnv = providerKeyEnvName(modelSpec);
  const apiKey = env[keyEnv]?.trim() || undefined;
  const provider = createProviderFromModel(modelSpec, {
    ...(apiKey ? { apiKey } : {}),
    timeoutMs: options.timeoutMs ?? 120000,
    ...(options.retry !== undefined ? { retry: options.retry } : {}),
  });
  return { provider, keyEnv, hasKey: Boolean(apiKey) };
}

/** A ProviderRegistry holding exactly the one live provider for this run. */
export function buildProviderRegistry(modelSpec, env = process.env, options = {}) {
  const built = buildProvider(modelSpec, env, options);
  const registry = new ProviderRegistry().register(built.provider);
  return { registry, ...built };
}
