import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { assertSafeRunId } from "./checkpoints.js";

/**
 * Durable execution receipts for Tirion witness authoring (Milestone D, part 1).
 *
 * Private state lives under `.state/<runId>/` next to the workflow
 * checkpoint, written with the same atomic tmp-file + rename pattern as
 * checkpoints.js. Per authoring attempt:
 *
 *   witness-attempt-<n>.json       receipt (intent -> completed | failed)
 *   witness-attempt-<n>.test.js    validated test content (completed only)
 *
 * The validated content is written BEFORE the completion receipt, so the
 * receipt is the commit marker: an intent with no confirmed result is
 * uncertain and must HOLD for reconciliation, never blindly re-invoke the
 * worker. Receipts never contain credentials, prompts, or provider
 * responses — only identity fields, timestamps, sizes, and a content hash.
 */

export class ReceiptError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ReceiptError";
    this.code = code; // "corrupt" | "mismatch"
  }
}

const RECEIPT_VERSION = 1;
const STATUSES = new Set(["intent", "completed", "failed"]);

function assertAttempt(attempt) {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new ReceiptError("corrupt", `Invalid attempt number: ${JSON.stringify(attempt)}`);
  }
  return attempt;
}

function assertIdentity({ runId, sha, fingerprint, filename }) {
  assertSafeRunId(runId);
  for (const [name, value] of [["sha", sha], ["fingerprint", fingerprint], ["filename", filename]]) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new ReceiptError("corrupt", `Missing ${name} in execution identity.`);
    }
  }
}

export function receiptFilePath(stateDir, runId, attempt) {
  return join(stateDir, assertSafeRunId(runId), `witness-attempt-${assertAttempt(attempt)}.json`);
}

export function witnessFilePath(stateDir, runId, attempt) {
  return join(stateDir, assertSafeRunId(runId), `witness-attempt-${assertAttempt(attempt)}.test.js`);
}

function atomicWriteText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

function writeReceipt(stateDir, runId, attempt, receipt) {
  const file = receiptFilePath(stateDir, runId, attempt);
  atomicWriteText(file, JSON.stringify(receipt, null, 2));
  return receipt;
}

function validateShape(receipt, expected, file) {
  const corrupt = (detail) => new ReceiptError("corrupt", `Corrupt execution receipt at ${file}: ${detail}`);
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw corrupt("not an object");
  if (receipt.version !== RECEIPT_VERSION) throw corrupt(`unsupported version ${JSON.stringify(receipt.version)}`);
  if (!STATUSES.has(receipt.status)) throw corrupt(`unknown status ${JSON.stringify(receipt.status)}`);
  const fields = {
    runId: expected.runId,
    sha: expected.sha,
    fingerprint: expected.fingerprint,
    filename: expected.filename,
    attempt: expected.attempt,
  };
  for (const [name, want] of Object.entries(fields)) {
    if (receipt[name] !== want) {
      throw new ReceiptError(
        "mismatch",
        `Execution receipt mismatch on ${name}: expected ${JSON.stringify(want)}, found ${JSON.stringify(receipt[name])}.`,
      );
    }
  }
  if (typeof receipt.startedAt !== "string" || receipt.startedAt.trim() === "") {
    throw corrupt("missing startedAt timestamp");
  }
  if (receipt.status === "completed") {
    if (typeof receipt.completedAt !== "string" || receipt.completedAt.trim() === "") {
      throw corrupt("completed receipt is missing completedAt");
    }
    if (typeof receipt.witnessSha256 !== "string" || receipt.witnessSha256.trim() === "") {
      throw corrupt("completed receipt is missing witnessSha256");
    }
    if (!Number.isInteger(receipt.witnessBytes) || receipt.witnessBytes < 0) {
      throw corrupt("completed receipt is missing witnessBytes");
    }
  }
  if (receipt.status === "failed" && (typeof receipt.failureReason !== "string" || receipt.failureReason.trim() === "")) {
    throw corrupt("failed receipt is missing failureReason");
  }
  return receipt;
}

/**
 * Read a receipt file if present. Returns undefined ONLY when the file is
 * missing; an existing file containing JSON null, an array, a primitive,
 * or malformed JSON is preserved/thrown as corrupt state downstream — it
 * must never be confused with "no receipt".
 */
function readReceiptIfPresent(stateDir, runId, attempt) {
  const file = receiptFilePath(stateDir, runId, attempt);
  if (!existsSync(file)) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new ReceiptError("corrupt", `Corrupt execution receipt at ${file}: ${error.message}`);
  }
  return parsed;
}

/**
 * Sanitize a failure reason before it is persisted or returned: collapse
 * whitespace, redact key-shaped tokens and `key=value` secrets, cap length.
 * Authoring errors from witness.js are already fixed safe messages; this is
 * defense in depth for anything else reaching a receipt.
 */
export function sanitizeFailureReason(value) {
  const text = String(value ?? "unknown error")
    .replace(/(nvapi|sk)-[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)\S+/gi, "$1***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  return text || "unknown error";
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Persist the intent to invoke the worker for one authoring attempt.
 * Must be called BEFORE invoking the worker.
 */
export function persistExecutionIntent(stateDir, { runId, sha, fingerprint, attempt, filename, now = () => new Date().toISOString() } = {}) {
  const identity = { runId, sha, fingerprint, attempt, filename };
  assertSafeRunId(runId);
  assertAttempt(attempt);
  assertIdentity(identity);
  return writeReceipt(stateDir, runId, attempt, {
    version: RECEIPT_VERSION,
    runId,
    sha,
    fingerprint,
    attempt,
    filename,
    status: "intent",
    startedAt: now(),
  });
}

/**
 * Persist validated test content plus the completion receipt. Content is
 * written atomically first; the receipt is the commit marker written last.
 * Call this immediately after the worker output has been validated and
 * BEFORE any replay/clean-suite/Stryker verification.
 */
export function persistCompletedWitness(stateDir, { runId, sha, fingerprint, attempt, filename, test, now = () => new Date().toISOString() } = {}) {
  assertSafeRunId(runId);
  assertAttempt(attempt);
  assertIdentity({ runId, sha, fingerprint, filename });
  if (typeof test !== "string" || test.trim() === "") {
    throw new ReceiptError("corrupt", "Refusing to persist an empty witness test.");
  }
  const contentFile = witnessFilePath(stateDir, runId, attempt);
  atomicWriteText(contentFile, test);

  let startedAt = now();
  try {
    const existing = readReceiptIfPresent(stateDir, runId, attempt);
    if (existing && typeof existing.startedAt === "string") startedAt = existing.startedAt;
  } catch {
    // A damaged prior receipt does not block recording this completion;
    // identity fields below are authoritative for the new receipt.
  }
  return writeReceipt(stateDir, runId, attempt, {
    version: RECEIPT_VERSION,
    runId,
    sha,
    fingerprint,
    attempt,
    filename,
    status: "completed",
    startedAt,
    completedAt: now(),
    witnessFile: contentFile.split(/[\\/]/).pop(),
    witnessBytes: Buffer.byteLength(test, "utf8"),
    witnessSha256: sha256(test),
  });
}

/**
 * Persist a confirmed failed attempt (the worker ran and its output was
 * rejected, or the worker failed). Never downgrades a completed receipt.
 * `reason` must already be sanitized by the caller (no secrets, no raw
 * provider responses); it is truncated defensively.
 */
export function persistFailedAttempt(stateDir, { runId, sha, fingerprint, attempt, filename, reason, now = () => new Date().toISOString() } = {}) {
  assertSafeRunId(runId);
  assertAttempt(attempt);
  assertIdentity({ runId, sha, fingerprint, filename });
  if (typeof reason !== "string" || reason.trim() === "") {
    throw new ReceiptError("corrupt", "Refusing to persist a failed attempt without a reason.");
  }
  const existing = readReceiptIfPresent(stateDir, runId, attempt);
  if (existing?.status === "completed") return existing;
  let startedAt = now();
  if (existing && typeof existing.startedAt === "string") startedAt = existing.startedAt;
  return writeReceipt(stateDir, runId, attempt, {
    version: RECEIPT_VERSION,
    runId,
    sha,
    fingerprint,
    attempt,
    filename,
    status: "failed",
    startedAt,
    failedAt: now(),
    failureReason: sanitizeFailureReason(reason),
  });
}

/**
 * Load and verify the receipted state for one authoring attempt.
 *
 * @returns {kind:"none"} | {kind:"intent", receipt} |
 *          {kind:"failed", receipt} | {kind:"completed", receipt, test}
 * @throws {ReceiptError} on corrupt, mismatched, or tampered persisted state.
 */
export function loadAuthoringState(stateDir, identity = {}) {
  const { runId, attempt } = identity;
  assertSafeRunId(runId);
  assertAttempt(attempt);
  assertIdentity(identity);
  const file = receiptFilePath(stateDir, runId, attempt);
  const raw = readReceiptIfPresent(stateDir, runId, attempt);
  if (raw === undefined) {
    // Orphaned content with no receipt is uncertain/corrupt state, not a
    // fresh attempt: never invoke the worker or overwrite the evidence.
    if (existsSync(witnessFilePath(stateDir, runId, attempt))) {
      throw new ReceiptError(
        "corrupt",
        `Orphaned persisted witness content for run "${runId}" attempt ${attempt} has no corresponding receipt.`,
      );
    }
    return { kind: "none" };
  }
  const receipt = validateShape(raw, identity, file);
  if (receipt.status === "intent") return { kind: "intent", receipt };
  if (receipt.status === "failed") return { kind: "failed", receipt };

  // Completed: the persisted content must exist and match the receipt hash.
  const contentFile = witnessFilePath(stateDir, runId, attempt);
  if (!existsSync(contentFile)) {
    throw new ReceiptError("corrupt", `Completed receipt at ${file} has no persisted witness content.`);
  }
  const test = readFileSync(contentFile, "utf8");
  if (Buffer.byteLength(test, "utf8") !== receipt.witnessBytes || sha256(test) !== receipt.witnessSha256) {
    throw new ReceiptError("corrupt", `Persisted witness content for run "${runId}" attempt ${attempt} does not match its receipt hash.`);
  }
  return { kind: "completed", receipt, test };
}

/**
 * Resolve one authoring attempt without ever repeating completed work:
 *
 * - completed receipt  -> reuse the persisted validated test (no invocation)
 * - intent only        -> HOLD (interrupted/uncertain; reconcile first)
 * - corrupt/mismatched -> HOLD (rejected)
 * - confirmed failed   -> {status:"failed"} so the caller can move to the
 *   next attempt with the recorded feedback (no invocation this attempt)
 * - no receipt         -> persist intent, invoke author(), persist the
 *   completed receipt immediately on success, or a failed receipt on a
 *   confirmed authoring error
 *
 * @returns {Promise<{status:"completed",test,reused:boolean} |
 *           {status:"failed",reason,previouslyFailed?:boolean} |
 *           {status:"hold",reason}>}
 */
export async function obtainPersistedWitness({
  stateDir,
  runId,
  sha,
  fingerprint,
  attempt,
  filename,
  author,
  now,
  onAuthoringStarted,
  onAuthoringCompleted,
  onAuthoringReused,
} = {}) {
  const identity = { runId, sha, fingerprint, attempt, filename };
  let state;
  try {
    state = loadAuthoringState(stateDir, identity);
  } catch (error) {
    if (error instanceof ReceiptError) return { status: "hold", reason: error.message };
    throw error;
  }
  if (state.kind === "completed") {
    onAuthoringReused?.({ attempt, filename });
    return { status: "completed", test: state.test, reused: true };
  }
  if (state.kind === "intent") {
    return {
      status: "hold",
      reason: `Authoring attempt ${attempt} for run "${runId}" was interrupted after its intent was persisted and before any confirmed result; reconcile before re-invoking the worker.`,
    };
  }
  if (state.kind === "failed") {
    return { status: "failed", reason: state.receipt.failureReason, previouslyFailed: true };
  }

  // No receipt: persist intent BEFORE invoking the worker.
  try {
    persistExecutionIntent(stateDir, { ...identity, now });
  } catch (error) {
    return { status: "hold", reason: `Could not persist authoring intent for run "${runId}" attempt ${attempt}: ${error.message}` };
  }
  onAuthoringStarted?.({ attempt, filename });

  let test;
  try {
    test = await author();
  } catch (error) {
    // Explicit classification (see witness.js): only confirmed validation
    // failures and explicitly confirmed worker failures may proceed to the
    // caller's next revision attempt. Timeouts, cancellations, unexpected
    // exceptions, and any other outcome are uncertain: HOLD without
    // invoking another worker, and leave the intent receipt in place.
    const classification = typeof error?.classification === "string" ? error.classification : "uncertain";
    const reason = sanitizeFailureReason(error?.message ?? error);
    const confirmed = classification === "validation" || classification === "confirmed-worker-failure";
    if (!confirmed) {
      return { status: "hold", reason: `Authoring outcome is uncertain (${classification}): ${reason}` };
    }
    try {
      persistFailedAttempt(stateDir, { ...identity, reason, now });
    } catch (persistError) {
      // A confirmed failure whose receipt cannot be persisted durably must
      // also HOLD rather than proceed as if the failure were recorded.
      return {
        status: "hold",
        reason: `Authoring failed (${classification}) but its failed receipt could not be persisted for run "${runId}" attempt ${attempt}: ${sanitizeFailureReason(persistError?.message ?? persistError)}`,
      };
    }
    return { status: "failed", reason };
  }

  try {
    persistCompletedWitness(stateDir, { ...identity, test, now });
  } catch (error) {
    // Worker succeeded but completion could not be confirmed durably:
    // the intent remains, so this attempt is uncertain, not failed.
    return { status: "hold", reason: `Authoring produced a witness but its completion receipt could not be persisted for run "${runId}" attempt ${attempt}: ${error.message}` };
  }
  onAuthoringCompleted?.({ attempt, filename, witnessBytes: Buffer.byteLength(test, "utf8") });
  return { status: "completed", test, reused: false };
}
