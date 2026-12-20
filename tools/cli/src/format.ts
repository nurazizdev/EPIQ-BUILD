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

export function verdictColor(v: string): string {
  return v === "ACCEPTED" ? c.green(v) : v === "JUDGE_ERROR" ? c.yellow(v) : c.red(v);
}

function outcomeColor(o: string): string {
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
  const detail = r.verdictDetail.length ? ` (${r.verdictDetail.join(", ")})` : "";
  lines.push(
    `${c.bold("Verdict:")} ${verdictColor(r.verdict)}${detail}   ${c.bold("score")} ${r.score.total}/100   ${c.dim(`[${r.runnerClass}, ${secs(r.timings.totalMs)}, run ${r.runId}]`)}`,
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
    lines.push(c.red(indent(g.message ?? "", "    ")));
  for (const ch of r.checks) {
    const tags = [ch.stage, ch.severity, ch.cwe, ch.blocking ? "" : "non-blocking"].filter(Boolean).join(" ");
    lines.push(
      `  ${outcomeColor(ch.outcome)} ${ch.id.padEnd(36)} ${c.dim(tags.padEnd(30))} ${c.dim(secs(ch.durationMs))}`,
    );
    if (ch.outcome !== "PASS" && ch.message) lines.push(`  ${" ".repeat(12)} ${c.dim("↳")} ${ch.message}`);
  }
  return lines.join("\n");
}

function indent(s: string, pad: string): string {
  return s
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
}
