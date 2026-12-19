import assert from "node:assert/strict";
import { test } from "node:test";
import { readSonar } from "../src/sonar.js";

const SHA = "a".repeat(40);
const ENV = {
  SONAR_HOST_URL: "https://sonarcloud.io/", SONAR_PROJECT_KEY: "owner_repo",
  SONAR_TOKEN: "test-token", GITHUB_REPOSITORY: "owner/repo",
};

function fakeFetch({ githubSha = SHA, analysisSha = SHA, gate = "OK", coverage = true } = {}) {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const u = new URL(String(url));
    let body;
    if (u.hostname === "api.github.com") body = { sha: githubSha };
    else if (u.pathname === "/api/project_analyses/search") body = { analyses: [{ revision: analysisSha, key: "analysis-1" }] };
    else if (u.pathname === "/api/measures/component_tree") {
      body = { components: [{ path: "src/gate.js", measures: [
        ...(coverage ? [{ metric: "coverage", value: "87.5" }] : []),
        { metric: "complexity", value: "3" }, { metric: "uncovered_conditions", value: "1" },
      ] }] };
    } else if (u.pathname === "/api/issues/search") {
      body = { issues: [{ rule: "s:S1", component: "owner:src/gate.js", line: 12, severity: "blocker" }] };
    } else if (u.pathname === "/api/qualitygates/project_status") body = { projectStatus: { status: gate } };
    else throw new Error(`Unexpected fetch ${u}`);
    return { ok: true, status: 200, json: async () => body };
  };
  return { calls, request };
}

test("readSonar returns gate, coverage and issues without sending Sonar auth to GitHub", async () => {
  const { calls, request } = fakeFetch();
  const result = await readSonar(SHA, ENV, request);
  assert.deepEqual(result, {
    gate: "OK", analysisId: "analysis-1", coverage: 87.5, complexity: 3, uncoveredConditions: 1,
    issues: [{ rule: "s:S1", component: "owner:src/gate.js", line: 12 }],
  });
  const github = calls.find((c) => c.url.startsWith("https://api.github.com/"));
  assert.equal(github.options.headers.Authorization, undefined);
  assert.ok(!JSON.stringify(github.options.headers).includes(ENV.SONAR_TOKEN));
  const sonar = calls.find((c) => c.url.includes("/api/project_analyses/search"));
  assert.equal(sonar.options.headers.Authorization, "Bearer test-token");
});

test("readSonar rejects stale GitHub and Sonar SHAs", async () => {
  await assert.rejects(readSonar(SHA, ENV, fakeFetch({ githubSha: "b".repeat(40) }).request), /must match/);
  await assert.rejects(readSonar(SHA, ENV, fakeFetch({ analysisSha: "b".repeat(40) }).request), /must match/);
});

test("readSonar rejects a failed quality gate", async () => {
  await assert.rejects(readSonar(SHA, ENV, fakeFetch({ gate: "ERROR" }).request), /Sonar main gate: gate-not-ok/);
});

test("readSonar rejects missing coverage for src/gate.js", async () => {
  await assert.rejects(readSonar(SHA, ENV, fakeFetch({ coverage: false }).request), /Sonar coverage missing/);
});

test("readSonar refuses an untrusted Sonar host before any fetch", async () => {
  const { calls, request } = fakeFetch();
  await assert.rejects(readSonar(SHA, { ...ENV, SONAR_HOST_URL: "https://example.com" }, request), /Check SONAR_HOST_URL/);
  assert.equal(calls.length, 0);
});
