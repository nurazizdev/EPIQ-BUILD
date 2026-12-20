import type { Report } from "@epiq/contracts";

const useColor = process.stdout.isTTY && !process.env["NO_COLOR"];
const paint = (code: number) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
export const c = {
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  dim: paint(2),
  bold: paint(1),
  cyan: paint(36),
};

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

// ---------------------------------------------------------------------------------------------------
// Terminal safety (THREAT_MODEL: hostile submissions). Check messages, gate messages, build output, app
// logs and evidence are attacker-controlled. Printed raw, an ESC or CSI starts an ANSI/OSC sequence that
// can move the cursor over the verdict line, retitle the window or write the clipboard (OSC 52). Escaping
// every C0/C1 control character (and DEL) neutralizes every such sequence: without its introducer, the
// rest is plain text. Bidi overrides (Trojan Source) and line/paragraph separators are escaped too.
// ---------------------------------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const UNSAFE_LINE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** Same set minus "\n" (U+000A). */
// eslint-disable-next-line no-control-regex
const UNSAFE_BLOCK = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const UNSAFE_JSON = /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

const hex = (code: number, width: number) => code.toString(16).padStart(width, "0");
const NAMED: Readonly<Record<string, string>> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
const escapeChar = (ch: string): string => {
  const code = ch.charCodeAt(0);
  return NAMED[ch] ?? (code <= 0xff ? `\\x${hex(code, 2)}` : `\\u${hex(code, 4)}`);
};

/** An untrusted string for one terminal line: every control character, newlines included, is escaped. */
export function safe(s: unknown): string {
  return String(s ?? "").replace(UNSAFE_LINE, escapeChar);
}

/** An untrusted multi-line excerpt (build output, app logs, stack traces): like `safe`, but keeps "\n". */
export function safeBlock(s: unknown): string {
  return String(s ?? "").replace(UNSAFE_BLOCK, escapeChar);
}

/**
 * JSON for the terminal. JSON.stringify already escapes U+0000–U+001F, but not DEL, the C1 range
 * (U+009B is a one-byte CSI) or bidi overrides; those become \uXXXX escapes, which is still valid JSON.
 */
export function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(UNSAFE_JSON, (ch) => `\\u${hex(ch.charCodeAt(0), 4)}`);
}

export function verdictColor(verdict: string): string {
  const v = safe(verdict);
  return v === "ACCEPTED" ? c.green(v) : v === "JUDGE_ERROR" ? c.yellow(v) : c.red(v);
}

function outcomeColor(outcome: string): string {
  const o = safe(outcome);
  const pad = o.padEnd(12);
  return o === "PASS"
    ? c.green(pad)
    : o === "SKIPPED"
      ? c.dim(pad)
      : o === "ERROR"
        ? c.yellow(pad)
        : c.red(pad);
}

export function formatReport(r: Report): string {
  const lines: string[] = [];
  const detail = r.verdictDetail.length ? ` (${r.verdictDetail.map(safe).join(", ")})` : "";
  lines.push(
    `${c.bold("Verdict:")} ${verdictColor(r.verdict)}${detail}   ${c.bold("score")} ${r.score.total}/100   ${c.dim(`[${safe(r.runnerClass)}, ${secs(r.timings.totalMs)}, run ${safe(r.runId)}]`)}`,
  );
  lines.push(
    c.dim(
      `  score: functional ${r.score.functional} · security ${r.score.security} · reliability ${r.score.reliability} · performance ${r.score.performance} · quality ${r.score.quality}`,
    ),
  );
  lines.push(
    `  gates: ${r.gates.map((g) => `${g.gate} ${g.ok ? c.green("ok") : c.red("FAILED")} ${c.dim(secs(g.durationMs))}`).join(" | ")}`,
  );
  for (const g of r.gates.filter((g) => !g.ok && g.message))
    lines.push(c.red(indent(safeBlock(g.message), "    ")));
  for (const ch of r.checks) {
    const tags = safe(
      [ch.stage, ch.severity, ch.cwe, ch.blocking ? "" : "non-blocking"].filter(Boolean).join(" "),
    );
    lines.push(
      `  ${outcomeColor(ch.outcome)} ${safe(ch.id).padEnd(36)} ${c.dim(tags.padEnd(30))} ${c.dim(secs(ch.durationMs))}`,
    );
    if (ch.outcome !== "PASS" && ch.message)
      lines.push(`  ${" ".repeat(12)} ${c.dim("↳")} ${safe(ch.message)}`);
  }
  return lines.join("\n");
}

function indent(s: string, pad: string): string {
  return s
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
}
