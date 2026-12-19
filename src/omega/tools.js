import { realpathSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { tool } from "@future-agi/omega-core";

const DEFAULT_MAX_BYTES = 32768;

/**
 * Read a UTF-8 text file confined to `rootDir`.
 *
 * - `relativePath` must be relative and, after resolving `.`/`..` and
 *   symlinks, must stay inside the root.
 * - The file must exist, be a regular file, and fit the size cap.
 *
 * Throws an Error with a plain message on any violation; this is
 * deterministic infrastructure, not agent judgment.
 *
 * @returns {{relativePath: string, text: string}}
 */
export function readConfinedText(rootDir, relativePath, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (typeof relativePath !== "string" || relativePath.trim() === "") {
    throw new Error("read_case: path must be a non-empty relative path string.");
  }
  if (isAbsolute(relativePath)) {
    throw new Error(`read_case: absolute paths are not allowed: ${relativePath}`);
  }
  const root = realpathSync(resolve(rootDir));
  const target = resolve(root, relativePath);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`read_case: path escapes the project root: ${relativePath}`);
  }
  let realTarget;
  try {
    realTarget = realpathSync(target);
  } catch {
    throw new Error(`read_case: file not found inside project root: ${relativePath}`);
  }
  const realRel = relative(root, realTarget);
  if (realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error(`read_case: path escapes the project root: ${relativePath}`);
  }
  const stat = statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`read_case: not a regular file: ${relativePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`read_case: file exceeds ${maxBytes} bytes: ${relativePath}`);
  }
  return {
    relativePath: realRel.split(sep).join("/"),
    text: readFileSync(realTarget, "utf8"),
  };
}

/**
 * The `read_case` Omega tool: deterministic, read-only access to project
 * files for the workflow's tool steps. Agents themselves are given no tools
 * in Milestone A; file content reaches them through tool-step templates.
 */
export function createReadCaseTool(rootDir) {
  return tool({
    name: "read_case",
    description:
      "Read a UTF-8 text file inside the Night Witness project root. Path must be project-relative; escapes, absolute paths and oversized files are rejected.",
    inputSchema: { path: "string" },
    execute: ({ path }) => readConfinedText(rootDir, path),
  });
}
