import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReadCaseTool, readConfinedText } from "../src/omega/tools.js";

function tempProject() {
  const root = mkdtempSync(join(tmpdir(), "nw-tools-"));
  mkdirSync(join(root, "examples"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "examples", "case.md"), "# case\n");
  writeFileSync(join(root, "src", "gate.js"), "export const x = 1;\n");
  return root;
}

test("readConfinedText reads project-relative files", () => {
  const root = tempProject();
  const read = readConfinedText(root, "examples/case.md");
  assert.equal(read.relativePath, "examples/case.md");
  assert.equal(read.text, "# case\n");
});

test("readConfinedText rejects escapes, absolute paths, missing files, and directories", () => {
  const root = tempProject();
  assert.throws(() => readConfinedText(root, "../outside.txt"), /escapes the project root/);
  assert.throws(() => readConfinedText(root, "examples/../../outside.txt"), /escapes the project root/);
  assert.throws(() => readConfinedText(root, join(root, "src", "gate.js")), /absolute paths are not allowed/);
  assert.throws(() => readConfinedText(root, "examples/missing.md"), /not found/);
  assert.throws(() => readConfinedText(root, "examples"), /not a regular file/);
});

test("readConfinedText enforces the size cap", () => {
  const root = tempProject();
  writeFileSync(join(root, "examples", "big.md"), "x".repeat(100));
  assert.throws(() => readConfinedText(root, "examples/big.md", { maxBytes: 10 }), /exceeds 10 bytes/);
});

test("createReadCaseTool exposes a read_case tool that delegates to the confined reader", async () => {
  const root = tempProject();
  const def = createReadCaseTool(root);
  assert.equal(def.name, "read_case");
  const out = await def.execute({ path: "src/gate.js" }, {});
  assert.match(out.text, /export const x/);
  await assert.rejects(async () => def.execute({ path: "../escape" }, {}), /escapes/);
});
