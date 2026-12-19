import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Load a local .env file (if present) into process.env.
 * Node >= 22 provides process.loadEnvFile; a missing file is not an error.
 * Returns true when a file was loaded.
 */
export function loadEnvFileIfExists(envPath = join(process.cwd(), ".env")) {
  if (!existsSync(envPath)) return false;
  process.loadEnvFile(envPath);
  return true;
}

/**
 * Read Night Witness configuration from an env-like object.
 * Never returns secret values for logging: use hasSecret() for presence checks.
 */
export function getConfig(env = process.env) {
  return {
    model: env.OMEGA_MODEL?.trim() || "",
    sonarHostUrl: env.SONAR_HOST_URL?.trim() || "",
    sonarProjectKey: env.SONAR_PROJECT_KEY?.trim() || "",
    sonarOrg: env.SONAR_ORG?.trim() || "",
    githubRepository: env.GITHUB_REPOSITORY?.trim() || "",
  };
}

/** True when a non-empty value is present for `name` (value itself is never exposed). */
export function hasSecret(env, name) {
  return Boolean(env[name]?.trim());
}

/** Require OMEGA_MODEL; fail with the variable name, never a secret value. */
export function requireModel(env = process.env) {
  const { model } = getConfig(env);
  if (!model) {
    throw new Error(
      "OMEGA_MODEL is not set. Copy .env.example to .env and set OMEGA_MODEL=<vendor>:<model> (see README).",
    );
  }
  const [vendor, ...rest] = model.split(":");
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(vendor) || rest.join(":").trim() === "") {
    throw new Error(
      `OMEGA_MODEL must look like <vendor>:<model> (vendor is a single token before the first colon), got "${model}". Example: nvidia:nvidia/nemotron-3-ultra-550b-a55b`,
    );
  }
  return model;
}
