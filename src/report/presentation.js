/**
 * Shared presentation helpers for the private (D.5.1) and public (D.5.2)
 * morning reports. Pure deterministic formatting only — no I/O, no
 * evidence access, no verification logic.
 */

export function escapeMarkdown(value) {
  return String(value ?? "")
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\\/g, "\\\\")
    .replace(/([`*_[\]|])/g, "\\$1");
}

export function singleLine(value, max = 240) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function avail(value, format = (v) => escapeMarkdown(singleLine(v))) {
  if (value === null || value === undefined || value === "") return "Unavailable";
  return format(value);
}

export function fmtPct(fraction) {
  return Number.isFinite(fraction) ? `${(fraction * 100).toFixed(2)}%` : "Unavailable";
}

export function fmtPp(value) {
  if (!Number.isFinite(value)) return "Unavailable";
  return `${value > 0 ? "+" : ""}${value.toFixed(2)} pp`;
}

export function fmtInt(value) {
  return Number.isInteger(value) ? String(value) : "Unavailable";
}

export function fmtCoverage(value) {
  return typeof value === "number" && Number.isFinite(value) ? `${value}%` : "Unavailable";
}

export function formatDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "Unavailable";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n) => String(n).padStart(2, "0");
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`;
  return `${seconds}s`;
}

const STATUS_LABELS = {
  passed: "✅ Passed",
  failed: "❌ Failed",
  held: "❌ Held",
  attention: "⚠️ Requires attention",
  confirmed: "✅ Confirmed",
  unavailable: "— Unavailable",
};

/** Consistent verification-checklist cell, e.g. `✅ Passed (2 passing)`. */
export function statusCell(state, detail) {
  const label = STATUS_LABELS[state] ?? "— Unavailable";
  return detail ? `${label} (${detail})` : label;
}

export function limitationLabel(limitation) {
  if (typeof limitation === "string") return limitation;
  return `${limitation.code}${limitation.count !== undefined ? ` (${limitation.count})` : ""}`;
}

/** Render a limitation entry as an inline code span (codes are our own validated strings). */
export function limitationInline(limitation) {
  const code = typeof limitation === "string" ? limitation : limitation.code;
  const suffix = typeof limitation === "string" || limitation.count === undefined ? "" : ` (${limitation.count})`;
  return `\`${code}\`${suffix}`;
}
