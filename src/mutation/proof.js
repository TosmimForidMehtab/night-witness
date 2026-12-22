import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildTirionEnv } from "../tirion/worker.js";
import { parseMutationReport } from "./parse.js";

// Scratch commands get paths, never the runner's model and Sonar credentials.
function run(cwd, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd, env: buildTirionEnv(), timeout: 180000, maxBuffer: 8 * 1024 * 1024,
    windowsHide: true, ...options,
  });
  if (result.error || result.signal) throw new Error("Process interrupted: " + (result.error?.code || result.signal));
  return result;
}

function checked(cwd, command, args, label, options) {
  const result = run(cwd, command, args, options);
  if (result.status !== 0) throw new Error(label + " failed (exit " + result.status + ")");
  return result.stdout;
}

export function gitExecutable() {
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    return join(programFiles, "Git", "cmd", "git.exe");
  }
  return "/usr/bin/git";
}

export function tarExecutable() {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    return join(systemRoot, "System32", "tar.exe");
  }
  return "/usr/bin/tar";
}

export function prepareSnapshot(root, dir, sha) {
  const archive = checked(root, gitExecutable(), ["archive", "--format=tar", sha, "src", "test", "examples",
    "package.json", "package-lock.json", "stryker.conf.json", ".gitignore"], "Snapshot");
  mkdirSync(dir);
  checked(dir, tarExecutable(), ["-xf", "-"], "Extract snapshot", { input: archive });
  const args = ["ci", "--ignore-scripts", "--prefer-offline", "--no-fund", "--no-audit"];
  if (process.env.npm_execpath) {
    checked(dir, process.execPath, [process.env.npm_execpath, ...args], "npm ci");
  } else if (process.platform === "win32") {
    checked(dir, "cmd.exe", ["/d", "/c", "npm.cmd", ...args], "npm ci");
  } else {
    checked(dir, "npm", args, "npm ci");
  }
}

export function cleanSuite(dir) {
  // The complete offline suite can exceed the default 180s scratch-command
  // timeout on slow machines; allow 10 minutes for cleanSuite only. Other
  // scratch commands (and Tirion's worker timeout) remain unchanged.
  const output = checked(dir, process.execPath, ["--test", "--test-reporter=tap"], "Clean suite", { timeout: 600000 }).toString();
  const passed = Number(output.match(/^# pass (\d+)/m)?.[1]);
  if (!passed) throw new Error("No passing tests in the clean suite.");
  return passed;
}

export function scanSnapshot(dir, destination) {
  const path = join(dir, "reports", "mutation", "mutation.json");
  rmSync(path, { force: true });
  checked(dir, process.execPath, ["node_modules/@stryker-mutator/core/bin/stryker.js", "run"], "Stryker");
  const raw = readFileSync(path, "utf8");
  const report = JSON.parse(raw);
  const source = readFileSync(join(dir, "src/gate.js"), "utf8");
  if (report.files?.["src/gate.js"]?.source !== source) throw new Error("Stryker source mismatch.");
  const parsed = parseMutationReport(report);
  if (!parsed.counts.total || parsed.holds.length || parsed.counts.Pending) {
    throw new Error("Incomplete mutation run or invalid mutants.");
  }
  writeFileSync(destination, raw);
  return parsed;
}

/**
 * Whether a parsed mutation record is supported by the replay
 * implementation (applyMutation below) and therefore eligible for
 * targeted execution and shift queues: an allowlisted surviving gate
 * mutation on a single line, with a non-empty original that differs
 * from the replacement, a valid single-line range, and a fingerprint.
 * The range-vs-source check itself happens in applyMutation at replay.
 */
export function isSupportedGateMutation(s, source) {
  if (!s || typeof s !== "object") return false;
  if (s.file !== "src/gate.js" || s.status !== "Survived") return false;
  if (typeof s.fingerprint !== "string" || s.fingerprint === "") return false;
  if (typeof s.original !== "string" || s.original === "") return false;
  if (typeof s.replacement !== "string" || s.original === s.replacement) return false;
  const { startPos, endPos } = s;
  if (!startPos || !endPos) return false;
  if (!Number.isInteger(startPos.line) || !Number.isInteger(startPos.column) ||
      !Number.isInteger(endPos.line) || !Number.isInteger(endPos.column)) return false;
  if (startPos.line < 1 || startPos.column < 1 || endPos.line !== startPos.line || endPos.column <= startPos.column) return false;
  if (s.line !== undefined && s.line !== startPos.line) return false;
  if (s.column !== undefined && s.column !== startPos.column) return false;
  // Stryker positions are 1-based start / exclusive end on one line, so
  // a supported range spans exactly the original text — an end column
  // beyond the original (e.g. 999 on a short line) is out of bounds.
  if (endPos.column - startPos.column !== s.original.length) return false;
  if (typeof source === "string") {
    const line = source.split("\n")[startPos.line - 1];
    if (line === undefined) return false;
    if (line.slice(startPos.column - 1, endPos.column - 1) !== s.original) return false;
  }
  return true;
}

export function applyMutation(source, survivor) {
  const { startPos, endPos, original, replacement } = survivor;
  const lines = source.split("\n");
  if (survivor.file !== "src/gate.js" || survivor.status !== "Survived" ||
      startPos.line !== endPos.line || !original || original === replacement) {
    throw new Error("Expected a single-line surviving gate mutation.");
  }
  const line = lines[startPos.line - 1];
  if (line?.slice(startPos.column - 1, endPos.column - 1) !== original) {
    throw new Error("Mutation range no longer matches the source.");
  }
  lines[startPos.line - 1] = line.slice(0, startPos.column - 1) + replacement + line.slice(endPos.column - 1);
  return lines.join("\n");
}

export function replayWitness(dir, evidence, filename, test) {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, filename), test);
  const file = join(dir, "src/gate.js");
  const args = ["--test", "--test-reporter=tap", filename];
  writeFileSync(file, evidence.source);
  checked(dir, process.execPath, args, "Isolated witness on original");
  writeFileSync(file, applyMutation(evidence.source, evidence.survivor));
  const altered = run(dir, process.execPath, args);
  const output = altered.stdout.toString();
  if (altered.status !== 1 || !output.includes("ERR_ASSERTION") || !/^# fail 1\s*$/m.test(output)) {
    throw new Error("Witness must fail by assertion on the selected mutant alone.");
  }
  return output;
}

export function confirmKill(parsed, survivor) {
  const matches = parsed.mutations.filter(m => m.fingerprint === survivor.fingerprint);
  if (matches.length !== 1 || matches[0].original !== survivor.original || matches[0].status !== "Killed") {
    throw new Error("The same surviving mutation must be killed by the new test.");
  }
}
