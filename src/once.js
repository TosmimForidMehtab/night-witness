import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireModel } from "./config.js";
import { maskKnownSecrets } from "./doctor.js";
import { cleanSuite, confirmKill, prepareSnapshot, replayWitness, scanSnapshot } from "./mutation/proof.js";
import { rankSurvivors, selectSurvivor } from "./mutation/rank.js";
import { runCase } from "./omega/case.js";
import { assertSafeRunId } from "./omega/checkpoints.js";
import { readSonar } from "./sonar.js";
import { authorWitness } from "./tirion/witness.js";

function newFilePatch(filename, text) {
  const lines = text.trimEnd().split("\n");
  return [
    `diff --git a/${filename} b/${filename}`, "new file mode 100644", "--- /dev/null",
    `+++ b/${filename}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => "+" + line), "",
  ].join("\n");
}

async function prove({ scratch, snapshot, dir, evidence, baselinePasses, record, services }, handoff) {
  const { line, column } = evidence.survivor;
  const filename = `test/witness-${line}-${column}.test.js`;
  const candidate = join(snapshot, filename);
  if (existsSync(candidate)) return { status: "HOLD", reason: "Witness file already exists." };

  let feedback;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const workspace = join(scratch, "author-" + attempt);
    mkdirSync(workspace);
    record("tirion", { attempt, filename });
    try {
      const test = await authorWitness({ dir: workspace, filename, evidence, ...handoff, feedback, worker: services.worker });
      const replay = replayWitness(join(scratch, "replay-" + attempt), evidence, filename, test);
      writeFileSync(join(dir, "assertion.tap"), replay);
      record("replay", { original: "pass", altered: "ERR_ASSERTION" });
      writeFileSync(candidate, test, { flag: "wx" });
      const passes = [cleanSuite(snapshot), cleanSuite(snapshot)];
      if (passes.some(count => count !== baselinePasses + 1)) throw new Error("Expected exactly one additional passing test.");
      record("clean", { passes });
      const after = services.scanSnapshot(snapshot, join(dir, "after-" + attempt + ".json"));
      confirmKill(after, evidence.survivor);
      record("after", { counts: after.counts, fingerprint: evidence.survivor.fingerprint, status: "Killed" });
      writeFileSync(join(dir, "witness.patch"), newFilePatch(filename, test));
      return { status: "PROVED", reason: "The new assertion caught the selected mutation. Review witness.patch." };
    } catch (error) {
      feedback = maskKnownSecrets(error.message);
      record("attempt-held", { attempt, reason: feedback });
      rmSync(candidate, { force: true });
    }
  }
  return { status: "HOLD", reason: feedback };
}

async function trial(context) {
  const { root, sha, snapshot, dir, record, runId, stateDir, services } = context;
  const sonar = await services.readSonar(sha);
  record("sonar", { gate: sonar.gate, coverage: sonar.coverage, analysisId: sonar.analysisId });
  services.prepareSnapshot(root, snapshot, sha);
  const baselinePasses = cleanSuite(snapshot);
  const before = services.scanSnapshot(snapshot, join(dir, "before.json"));
  record("baseline", { passes: baselinePasses, counts: before.counts });
  const survivor = selectSurvivor(rankSurvivors(before.survivors.filter(item => item.file === "src/gate.js")));
  if (!survivor) return { status: "HOLD", reason: "No surviving mutation in src/gate.js." };
  record("selected", { fingerprint: survivor.fingerprint, original: survivor.original, replacement: survivor.replacement });
  const evidence = {
    sha, sonar, survivor,
    source: readFileSync(join(snapshot, survivor.file), "utf8"),
    tests: readFileSync(join(snapshot, "test/gate.test.js"), "utf8"),
  };
  writeFileSync(join(dir, "evidence.json"), JSON.stringify(evidence, null, 2));
  const run = await runCase({
    model: services.model, providerRegistry: services.providerRegistry, evidence, stateDir, runId,
    generate: handoff => prove({ ...context, evidence, baselinePasses }, handoff),
    onEvent(event) {
      if (event.kind === "workflow.checkpointed") {
        record("omega", { step: event.checkpoint.superstep, next: event.checkpoint.nextNodeIds });
      }
    },
  });
  if (run.result.status !== "succeeded") throw new Error("Omega workflow failed.");
  writeFileSync(join(dir, "handoff.json"), JSON.stringify({ claim: run.claim, verdict: run.verdictText }, null, 2));
  return run.decision;
}

export async function runOnce(runId, root = process.cwd(), overrides = {}) {
  assertSafeRunId(runId);
  const services = { readSonar, prepareSnapshot, scanSnapshot, ...overrides };
  services.model ??= requireModel();
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const sha = git("rev-parse", "--verify", "refs/heads/main^{commit}");
  if (git("status", "--porcelain")) throw new Error("Commit or set aside local changes before running.");
  const stateDir = join(root, ".state");
  const dir = join(stateDir, runId);
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(dir);
  const scratch = mkdtempSync(join(tmpdir(), "night-witness-"));
  const snapshot = join(scratch, "snapshot");
  function record(action, fields) {
    const entry = { ts: new Date().toISOString(), runId, sha, action, ...fields };
    appendFileSync(join(dir, "events.jsonl"), JSON.stringify(entry) + "\n");
    console.log(action, JSON.stringify(fields));
  }
  try {
    record("start", { sha, runner: git("rev-parse", "HEAD"), pid: process.pid });
    const decision = await trial({ root, sha, snapshot, dir, record, scratch, runId, stateDir, services });
    record("decision", decision);
    return decision.status === "PROVED" ? 0 : 1;
  } catch (error) {
    record("decision", { status: "HOLD", reason: maskKnownSecrets(error.message) });
    return 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
