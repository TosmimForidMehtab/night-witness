import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertSafeRunId } from "./checkpoints.js";

/**
 * Exclusive per-run lock (Milestone D.4, redesigned after race review)
 * using only native Node.js APIs — specifically a dedicated SQLite
 * database (`.state/run-locks.db`, via the built-in `node:sqlite`) whose
 * transactions provide the cross-process mutual exclusion.
 *
 * Why SQLite transactions instead of a lock file + rename games: every
 * acquire/reclaim/release runs inside `BEGIN IMMEDIATE`, so at most one
 * contender inspects-a-row-and-acts at a time, and the row mutation is a
 * compare-and-swap on the inspected token (`UPDATE ... WHERE token = ?`)
 * or a delete guarded by the same token+pid. There is no window in which
 * a live owner's lock can be renamed away, exposed as free, or deleted by
 * a delayed contender or a non-owner release: ownership changes only by
 * the row holder inside a transaction, after a token check. Stale
 * reclamation is the same CAS update: it succeeds only if the row still
 * carries the exact token inspected while the dead pid was verified.
 *
 * Crash recovery: the row persists in the database file. A killed owner's
 * row is reclaimed only when its pid is verifiably dead on this host, its
 * hostname matches, and its timestamp is sane — age alone never reclaims
 * (a reused pid reads as alive). Corrupt rows and legacy `.lock.json`
 * files (pre-SQLite format) are rejected, never silently accepted or
 * removed.
 */

export class LockError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "LockError";
    this.code = code; // "held" | "corrupt" | "not-owner" | "uncertain" | "io"
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS run_locks (
  run_id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  token TEXT NOT NULL,
  hostname TEXT NOT NULL,
  created_at TEXT NOT NULL
);`;

export function lockDbPath(stateDir) {
  return join(stateDir, "run-locks.db");
}

/** Legacy (pre-SQLite) lock file path; presence is guarded, never auto-removed. */
export function runLockPath(stateDir, runId) {
  return join(stateDir, `${assertSafeRunId(runId)}.lock.json`);
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH: no such process. EPERM/other: the process exists (or the
    // check itself is uncertain) — treat conservatively as alive.
    return error?.code !== "ESRCH";
  }
}

function parseLegacyLockFile(raw, path, expectedRunId) {
  const corrupt = (detail) => new LockError("corrupt", `Corrupt lock metadata at ${path}: ${detail}.`);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw corrupt(error.message);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw corrupt("not an object");
  if (parsed.version !== 1) throw corrupt(`unsupported version ${JSON.stringify(parsed.version)}`);
  if (parsed.runId !== expectedRunId) throw corrupt(`runId ${JSON.stringify(parsed.runId)} does not match ${JSON.stringify(expectedRunId)}`);
  if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) throw corrupt("missing or invalid pid");
  if (typeof parsed.token !== "string" || parsed.token.trim() === "") throw corrupt("missing token");
  if (typeof parsed.hostname !== "string" || parsed.hostname.trim() === "") throw corrupt("missing hostname");
  if (typeof parsed.createdAt !== "string" || Number.isNaN(Date.parse(parsed.createdAt))) throw corrupt("missing or invalid createdAt");
  return parsed;
}

function validateRow(row, runId) {
  const corrupt = (detail) => new LockError("corrupt", `Corrupt lock metadata for run "${runId}": ${detail}.`);
  if (!row || typeof row !== "object") throw corrupt("missing row");
  if (row.run_id !== runId) throw corrupt(`run_id ${JSON.stringify(row.run_id)} does not match ${JSON.stringify(runId)}`);
  if (!Number.isInteger(row.pid) || row.pid <= 0) throw corrupt("missing or invalid pid");
  if (typeof row.token !== "string" || row.token.trim() === "") throw corrupt("missing token");
  if (typeof row.hostname !== "string" || row.hostname.trim() === "") throw corrupt("missing hostname");
  if (typeof row.created_at !== "string" || Number.isNaN(Date.parse(row.created_at))) throw corrupt("missing or invalid createdAt");
  return { version: 1, runId, pid: row.pid, token: row.token, hostname: row.hostname, createdAt: row.created_at };
}

function openLockDb(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const db = new DatabaseSync(lockDbPath(stateDir));
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

function heldError(runId, meta) {
  return new LockError("held", `Run "${runId}" is locked by pid ${meta.pid} on ${meta.hostname} since ${meta.createdAt}.`);
}

/** Current lock row metadata for a run, or undefined when unlocked. Throws on corrupt rows. */
export function readLockMetadata(stateDir, runId) {
  assertSafeRunId(runId);
  const dbPath = lockDbPath(stateDir);
  if (!existsSync(dbPath)) return undefined;
  const db = openLockDb(stateDir);
  try {
    const row = db.prepare("SELECT run_id, pid, token, hostname, created_at FROM run_locks WHERE run_id = ?").get(runId);
    return row === undefined ? undefined : validateRow(row, runId);
  } finally {
    db.close();
  }
}

/**
 * Release a lock only when the caller's token+pid still own the row,
 * checked and deleted inside one IMMEDIATE transaction. A non-owner
 * attempt changes nothing. Returns true when released, false when no
 * lock row exists.
 */
export function releaseRunLock(stateDir, runId, { token, pid } = {}) {
  assertSafeRunId(runId);
  const db = openLockDb(stateDir);
  let begun = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    begun = true;
    const row = db.prepare("SELECT run_id, pid, token, hostname, created_at FROM run_locks WHERE run_id = ?").get(runId);
    if (row === undefined) {
      db.exec("COMMIT");
      return false;
    }
    const meta = validateRow(row, runId);
    if (meta.token !== token || meta.pid !== pid) {
      throw new LockError("not-owner", `Lock for run "${runId}" is owned by pid ${meta.pid}; only its owner may release it.`);
    }
    const result = db.prepare("DELETE FROM run_locks WHERE run_id = ? AND token = ? AND pid = ?").run(runId, token, pid);
    if (Number(result.changes) !== 1) {
      throw new LockError("uncertain", `Lock for run "${runId}" changed during release; ownership is uncertain.`);
    }
    db.exec("COMMIT");
    begun = false;
    return true;
  } catch (error) {
    if (begun) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } }
    if (error instanceof LockError) throw error;
    throw new LockError("io", `Could not release lock for run "${runId}": ${error.message}`);
  } finally {
    db.close();
  }
}

/**
 * Acquire the exclusive lock for one run.
 *
 * The whole inspect-and-act sequence runs in one BEGIN IMMEDIATE
 * transaction, so no contender can interleave between inspection and
 * mutation: a delayed contender either waits (busy_timeout) and then
 * sees the live row, or its compare-and-swap matches zero rows.
 */
export function acquireRunLock(stateDir, runId, options = {}) {
  assertSafeRunId(runId);
  const pid = options.pid ?? process.pid;
  const token = options.token ?? randomUUID();
  const hostname = options.hostname ?? osHostname() ?? "unknown";
  const now = options.now ?? (() => new Date().toISOString());
  const alive = options.isAlive ?? isProcessAlive;
  const dbPath = lockDbPath(stateDir);
  mkdirSync(stateDir, { recursive: true });

  // Legacy guard: a pre-SQLite .lock.json file is never silently ignored
  // or removed; valid legacy locks read as held, corrupt ones as corrupt.
  const legacyPath = runLockPath(stateDir, runId);
  if (existsSync(legacyPath)) {
    const legacy = parseLegacyLockFile(readFileSync(legacyPath, "utf8"), legacyPath, runId);
    throw heldError(runId, { pid: legacy.pid, hostname: legacy.hostname, createdAt: legacy.createdAt });
  }

  const db = openLockDb(stateDir);
  let begun = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    begun = true;
    const row = db.prepare("SELECT run_id, pid, token, hostname, created_at FROM run_locks WHERE run_id = ?").get(runId);
    const createdAt = now();
    if (row === undefined) {
      db.prepare("INSERT INTO run_locks (run_id, pid, token, hostname, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(runId, pid, token, hostname, createdAt);
      db.exec("COMMIT");
      begun = false;
      return makeHandle(stateDir, runId, pid, token, hostname, createdAt);
    }

    const existing = validateRow(row, runId);
    if (existing.pid === process.pid) throw heldError(runId, existing);
    if (existing.hostname !== hostname) {
      throw new LockError("uncertain", `Run "${runId}" lock is owned by pid ${existing.pid} on ${existing.hostname} (this host: ${hostname}); ownership is uncertain and the lock will not be removed.`);
    }
    if (Date.parse(existing.createdAt) > Date.parse(createdAt) + 60000) {
      throw new LockError("uncertain", `Run "${runId}" lock createdAt ${existing.createdAt} is in the future; ownership is uncertain and the lock will not be removed.`);
    }
    if (alive(existing.pid)) throw heldError(runId, existing);

    // Stale owner (pid dead on this host): compare-and-swap on the exact
    // inspected token+pid, still inside the same IMMEDIATE transaction.
    const result = db.prepare(
      "UPDATE run_locks SET pid = ?, token = ?, hostname = ?, created_at = ? WHERE run_id = ? AND token = ? AND pid = ?",
    ).run(pid, token, hostname, createdAt, runId, existing.token, existing.pid);
    if (Number(result.changes) !== 1) {
      throw new LockError("uncertain", `Lock for run "${runId}" changed during stale reclamation; ownership is uncertain.`);
    }
    db.exec("COMMIT");
    begun = false;
    return makeHandle(stateDir, runId, pid, token, hostname, createdAt);
  } catch (error) {
    if (begun) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } }
    if (error instanceof LockError) throw error;
    throw new LockError("io", `Could not acquire lock for run "${runId}": ${error.message}`);
  } finally {
    db.close();
  }
}

function makeHandle(stateDir, runId, pid, token, hostname, createdAt) {
  const handle = {
    runId,
    path: lockDbPath(stateDir),
    pid,
    token,
    hostname,
    createdAt,
    released: false,
    release() {
      if (handle.released) return false;
      const released = releaseRunLock(stateDir, runId, { token, pid });
      handle.released = released;
      return released;
    },
  };
  return handle;
}

/** Acquire, run `fn`, and always release (even when `fn` throws). */
export async function withRunLock(stateDir, runId, optionsOrFn, maybeFn) {
  const hasOptions = typeof optionsOrFn !== "function";
  const options = hasOptions ? (optionsOrFn ?? {}) : {};
  const fn = hasOptions ? maybeFn : optionsOrFn;
  if (typeof fn !== "function") throw new LockError("io", "withRunLock requires a function to run under the lock.");
  const handle = acquireRunLock(stateDir, runId, options);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}
