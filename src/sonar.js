import { getConfig } from "./config.js";
import { evaluateGate } from "./gate.js";

export async function readSonar(sha, env = process.env, request = fetch) {
  const { sonarHostUrl, sonarProjectKey, githubRepository } = getConfig(env);
  const host = sonarHostUrl.replace(/\/$/, "") || "https://sonarcloud.io";
  if (!["https://sonarcloud.io", "https://sonarqube.us"].includes(host) ||
      !sonarProjectKey || !/^[\w.-]+\/[\w.-]+$/.test(githubRepository)) {
    throw new Error("Check SONAR_HOST_URL, SONAR_PROJECT_KEY and GITHUB_REPOSITORY.");
  }

  async function get(url, headers = {}) {
    const response = await request(url, { headers, redirect: "error", signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${url.origin}${url.pathname}`);
    return response.json();
  }

  function sonar(path, params) {
    const url = new URL("/api/" + path, host);
    url.search = new URLSearchParams(params);
    return get(url, env.SONAR_TOKEN ? { Authorization: "Bearer " + env.SONAR_TOKEN } : {});
  }

  const [github, history, tree, issues] = await Promise.all([
    get(new URL(`https://api.github.com/repos/${githubRepository}/commits/main`)),
    sonar("project_analyses/search", { project: sonarProjectKey, branch: "main", ps: 1 }),
    sonar("measures/component_tree", {
      component: sonarProjectKey, branch: "main", qualifiers: "FIL", ps: 500,
      metricKeys: "coverage,complexity,uncovered_conditions",
    }),
    sonar("issues/search", { componentKeys: sonarProjectKey, branch: "main", resolved: false, ps: 100 }),
  ]);
  const analysis = history.analyses?.[0];
  if (github.sha !== sha || analysis?.revision !== sha || !analysis.key) {
    throw new Error("GitHub main, local main and Sonar analysis must match. Refresh main or wait for CI.");
  }
  const { projectStatus } = await sonar("qualitygates/project_status", { analysisId: analysis.key });
  const decision = evaluateGate({ status: projectStatus?.status, expectedSha: sha, actualSha: analysis.revision });
  if (!decision.allowed) throw new Error("Sonar main gate: " + decision.reason);

  const file = tree.components.find((entry) => entry.path === "src/gate.js");
  if (!file) throw new Error("Sonar has no measures for src/gate.js.");
  const metrics = Object.fromEntries(file.measures.map(({ metric, value }) => [metric, Number(value)]));
  if (!Number.isFinite(metrics.coverage)) throw new Error("Sonar coverage missing for src/gate.js.");
  return {
    gate: projectStatus.status,
    analysisId: analysis.key,
    coverage: metrics.coverage,
    complexity: metrics.complexity ?? null,
    uncoveredConditions: metrics.uncovered_conditions ?? null,
    issues: issues.issues.map(({ rule, component, line }) => ({ rule, component, line })),
  };
}
